import { readdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { settlementSchema } from "../../budget/src/index.js";
import { parseInput } from "../../contracts/src/index.js";
import { redact, Secret } from "../../secrets/src/index.js";
import {
	answerSchemas,
	changeFile,
	type ExecutionProvider,
	type ExecutionReport,
	type ExecutionRequest,
	executionReportSchema,
	executionRequestSchema,
	type LimitName,
	type ProviderResult,
	reportFile,
} from "./contract.js";
import { prepareWorkspace, UnusableChange } from "./workspace.js";

export * from "./contract.js";
export { type FakeStep, fakeProvider } from "./fake.js";

const failures = {
	outage: "The provider had an outage",
	"rate-limited": "The provider refused work because of a rate limit",
	misconfigured: "The provider refused the credential, account or model",
	"no-credential":
		"The provider got no credential, so nothing was used. Save it as an environment secret in `factory-agents`, under the name that `credentials.providerSecret` in `.factory/config.yml` gives",
	crashed: "The run crashed",
};

/**
 * Runs an agent on a copy of the project and leaves a report, and the change if
 * there is one, in `output`. It holds no credential that could write to GitHub,
 * and refuses to start where one is present. What it leaves is still untrusted:
 * another job has to validate it before anything is published.
 */
export async function execute(options: {
	provider: ExecutionProvider;
	request: ExecutionRequest;
	/** A checkout of the project that contains the base commit. */
	source: string;
	/** An empty directory for the report and the change. */
	output: string;
	environment: Record<string, string | undefined>;
	forbiddenSecrets: readonly string[];
}): Promise<ExecutionReport> {
	const { provider, environment, forbiddenSecrets } = options;
	const [source, output] = [options.source, options.output].map((path) =>
		resolve(path),
	) as [string, string];
	const request = parseInput(
		executionRequestSchema,
		options.request,
		"execution request",
	);
	const { runId, limits } = request;
	if (readdirSync(output).length) throw Error(`${output} must be empty`);
	const workspace = await prepareWorkspace({
		source,
		base: request.base,
		against: request.against,
		merge: request.merge,
		environment,
		allowed: provider.secrets ?? [],
		forbiddenSecrets,
	});
	const secrets = (provider.secrets ?? []).flatMap((name) =>
		environment[name] ? [new Secret(environment[name])] : [],
	);
	const explain = ({ kind, detail }: Failure) =>
		detail
			? `${failures[kind]}: ${redact(detail, secrets)}`.slice(0, 500)
			: failures[kind];
	/** The same value, with the credentials the run was given taken out. */
	const withoutCredentials = (value: unknown): unknown => {
		if (typeof value === "string") return redact(value, secrets);
		if (Array.isArray(value)) return value.map(withoutCredentials);
		if (typeof value !== "object" || value === null) return value;
		return Object.fromEntries(
			Object.entries(value).map(([key, part]) => [
				key,
				withoutCredentials(part),
			]),
		);
	};
	const finish = (report: Omit<ExecutionReport, "version" | "runId">) => {
		const complete = executionReportSchema.parse({
			version: 1,
			runId,
			...report,
		});
		writeFileSync(join(output, reportFile), `${JSON.stringify(complete)}\n`);
		return complete;
	};

	try {
		const answer = await withinTime(limits.runtimeSeconds, (signal) =>
			provider.run(request, {
				directory: workspace.directory,
				environment: workspace.environment,
				signal,
			}),
		).catch(
			(error): ProviderResult => ({
				status: "failed",
				kind: "crashed",
				detail: error instanceof Error ? error.message : String(error),
				usage: "unknown",
			}),
		);
		if (answer === undefined)
			return finish({
				outcome: "rejected",
				reason: `It did not finish within ${limits.runtimeSeconds} seconds`,
				usage: "unknown",
				hasChange: false,
			});
		if (answer.status === "failed")
			return finish({
				outcome: "infrastructure-failure",
				reason: explain(answer),
				usage: plausible(answer.usage),
				...(answer.estimated && { estimated: true }),
				hasChange: false,
			});
		const usage = plausible(answer.usage);
		const { estimated } = answer;
		const spent = { usage, ...(estimated && { estimated }) };
		const reject = (reason: string) =>
			finish({ outcome: "rejected", reason, ...spent, hasChange: false });
		const exceeded = answer.stoppedAt ?? exceededLimit(usage, limits);
		if (exceeded) return reject(usedUp(exceeded));
		const parsed = answerSchemas[request.task].safeParse(
			withoutCredentials(answer.output),
		);
		if (!parsed.success)
			return reject(
				answer.problem ?? "Its output does not have the agreed form",
			);
		const result = parsed.data;
		if (!request.canEdit || result.status !== "completed")
			return finish({
				outcome: "succeeded",
				...spent,
				answer: result,
				hasChange: false,
			});
		let hasChange: boolean;
		try {
			hasChange = await workspace.collect(join(output, changeFile));
		} catch (error) {
			return reject(
				error instanceof UnusableChange
					? error.message
					: "Its change could not be read",
			);
		}
		return hasChange
			? finish({ outcome: "succeeded", ...spent, answer: result, hasChange })
			: reject("It reports completed work but changed nothing");
	} finally {
		workspace.dispose();
	}
}

const limitNames = {
	tokens: "tokens",
	requests: "requests",
	aiCost: "money",
};
type Failure = Extract<ProviderResult, { status: "failed" }>;
type Reported = ExecutionReport["usage"];

/** Numbers that cannot be right are charged like numbers that are missing. */
const plausible = (usage: Reported): Reported =>
	settlementSchema.shape.usage.safeParse(usage).data ?? "unknown";

/**
 * Answers nothing when time ran out, whether or not the work stops by itself. A
 * provider that was only waiting for an outage to end can still say so.
 */
async function withinTime(
	seconds: number,
	work: (signal: AbortSignal) => Promise<ProviderResult>,
): Promise<ProviderResult | undefined> {
	const controller = new AbortController();
	const { signal } = controller;
	const timer = setTimeout(() => controller.abort(), seconds * 1000);
	const timeUp = new Promise<undefined>((done) =>
		signal.addEventListener("abort", () => setTimeout(done, 1_000)),
	);
	try {
		const answer = await Promise.race([work(signal), timeUp]);
		return signal.aborted && answer?.status !== "failed" ? undefined : answer;
	} catch (error) {
		// Stopping can end the work with an error of its own.
		if (signal.aborted) return undefined;
		throw error;
	} finally {
		clearTimeout(timer);
	}
}

/** Says to a person that a run ended at a limit. */
export const usedUp = (limit: LimitName) =>
	`It used up the ${limitNames[limit]} it was given`;

/** The first limit that a run went over, if any. */
export function exceededLimit(
	usage: Reported,
	limits: ExecutionRequest["limits"],
): LimitName | undefined {
	if (usage === "unknown") return undefined;
	for (const name of ["tokens", "requests", "aiCost"] as const) {
		const limit = limits[name];
		if (limit !== undefined && usage[name] > limit) return name;
	}
	return undefined;
}
