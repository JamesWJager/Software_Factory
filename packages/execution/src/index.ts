import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseInput } from "../../contracts/src/index.js";
import {
	changeFile,
	type ExecutionProvider,
	type ProviderResult,
	type RunReport,
	type RunRequest,
	reportFile,
	resultSchemas,
	runReportSchema,
	runRequestSchema,
} from "./contract.js";
import { prepareWorkspace } from "./workspace.js";

export * from "./contract.js";
export { type FakeStep, fakeProvider } from "./fake.js";

const failures = {
	outage: "The provider had an outage",
	"rate-limited": "The provider refused work because of a rate limit",
	crashed: "The run crashed",
};

/** Marks the end of the time a run was given. */
class TimeUp extends Error {}

/**
 * Runs an agent on a copy of the project and leaves a report, and the change if
 * there is one, in `output`. It holds no credential that could write to GitHub,
 * and refuses to start where one is present. What it leaves is still untrusted:
 * another job has to validate it before anything is published.
 */
export async function execute(options: {
	provider: ExecutionProvider;
	request: RunRequest;
	/** A checkout of the project that contains the base commit. */
	source: string;
	/** An empty directory for the report and the change. */
	output: string;
	environment: Record<string, string | undefined>;
	forbiddenSecrets: readonly string[];
}): Promise<RunReport> {
	const { provider, source, output, environment, forbiddenSecrets } = options;
	const request = parseInput(runRequestSchema, options.request, "run request");
	const { runId, limits } = request;
	const workspace = await prepareWorkspace({
		source,
		base: request.base,
		environment,
		allowed: provider.secrets ?? [],
		forbiddenSecrets,
	});
	const finish = (report: Omit<RunReport, "version" | "runId">) => {
		const complete = runReportSchema.parse({ version: 1, runId, ...report });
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
		).catch((): ProviderResult => {
			return { status: "failed", kind: "crashed", usage: "unknown" };
		});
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
				reason: failures[answer.kind],
				usage: answer.usage,
				hasChange: false,
			});
		const { usage, estimated } = answer;
		const spent = { usage, ...(estimated && { estimated }) };
		const reject = (reason: string) =>
			finish({ outcome: "rejected", reason, ...spent, hasChange: false });
		const exceeded = exceededLimit(answer, limits);
		if (exceeded) return reject(`It used more ${exceeded} than it was given`);
		const parsed = resultSchemas[request.task].safeParse(answer.output);
		if (!parsed.success)
			return reject("Its output does not have the agreed form");
		const result = parsed.data;
		const hasChange =
			request.canEdit &&
			result.status === "completed" &&
			(await workspace.collect(join(output, changeFile)));
		if (request.canEdit && result.status === "completed" && !hasChange)
			return reject("It reports completed work but changed nothing");
		return finish({ outcome: "succeeded", ...spent, result, hasChange });
	} finally {
		workspace.dispose();
	}
}

/** Answers nothing when time ran out, whether or not the work stops by itself. */
async function withinTime<T>(
	seconds: number,
	work: (signal: AbortSignal) => Promise<T>,
): Promise<T | undefined> {
	const controller = new AbortController();
	const timeUp = new TimeUp();
	let timer: NodeJS.Timeout | undefined;
	const limit = new Promise<never>((_resolve, reject) => {
		timer = setTimeout(() => {
			controller.abort(timeUp);
			reject(timeUp);
		}, seconds * 1000);
	});
	try {
		return await Promise.race([work(controller.signal), limit]);
	} catch (error) {
		if (error === timeUp) return undefined;
		throw error;
	} finally {
		clearTimeout(timer);
	}
}

function exceededLimit(
	{ usage }: Extract<ProviderResult, { status: "completed" }>,
	limits: RunRequest["limits"],
) {
	if (usage === "unknown") return undefined;
	for (const name of ["tokens", "requests", "aiCost"] as const) {
		const limit = limits[name];
		if (limit !== undefined && usage[name] > limit) return name;
	}
	return undefined;
}
