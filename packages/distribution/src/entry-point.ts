import { isDeepStrictEqual } from "node:util";
import {
	isDocument,
	isMap,
	isNode,
	isScalar,
	isSeq,
	parse,
	parseDocument,
	stringify,
} from "yaml";
import { z } from "zod";
import type { ProjectConfig } from "../../config/src/index.js";
import { clearingLabel } from "../../contracts/src/index.js";
import { type Compatibility, readCompatibility } from "./compatibility.js";

/** Holds the App keys. Only trusted jobs, which run no agent's code, use it. */
export const trustedEnvironment = "factory-trusted";
/** Holds what agents need, which is never a GitHub credential. */
export const agentEnvironment = "factory-agents";
/** The message by which the factory starts its own work. */
export const workEvent = "factory-work";
/** Starts the name of each job, which tells the factory's own checks apart. */
export const factoryJob = "Software Factory / ";
export const workflowPath = ".github/workflows/software-factory.yml";

/** Every credential the factory uses, and the one environment it belongs in. */
export function credentialsOf(config: ProjectConfig) {
	const { engineering, review } = config.identities;
	return [
		{
			name: engineering?.privateKeySecret,
			description: "Private key of the engineering App",
			environment: trustedEnvironment,
		},
		{
			name: review?.privateKeySecret,
			description: "Private key of the review App",
			environment: trustedEnvironment,
		},
		{
			name: config.credentials.providerSecret,
			description: "Execution provider credential",
			environment: agentEnvironment,
		},
	].flatMap(({ name, ...rest }) => (name ? [{ name, ...rest }] : []));
}

const checkoutAction =
	"actions/checkout@11d5960a326750d5838078e36cf38b85af677262";

export type EntryPoint = {
	compatibility: Pick<Compatibility, "repository" | "entryPoint">;
	/** The factory commit to run. */
	revision: string;
	/** Names of the secrets. Without all of them, the factory cannot work yet. */
	secrets?: EntryPointSecrets | undefined;
	/** Workflows of the project whose end the factory waits for. */
	waitsFor?: string[] | undefined;
};
export type EntryPointSecrets = {
	engineering: string;
	provider: string;
	/** Only for a project that lets the factory review. */
	review?: string;
};

/** The secrets a workflow needs, once the project has named every one. */
export function entryPointSecrets({
	identities,
	credentials,
}: ProjectConfig): EntryPointSecrets | undefined {
	const engineering = identities.engineering?.privateKeySecret;
	const provider = credentials.providerSecret;
	const review = identities.review?.privateKeySecret;
	return engineering && provider
		? { engineering, provider, ...(review && { review }) }
		: undefined;
}

const minutes = z.number().int().min(1).max(360);
/** What a project may change: how long each job may take. */
export type Adjustments = { timeouts: Record<string, number> };

function workflow(
	{ compatibility, revision, secrets, waitsFor }: EntryPoint,
	{ timeouts }: Adjustments,
) {
	const runtime = {
		uses: `${compatibility.repository}/.github/actions/runtime@${revision}`,
		with: { revision, "entry-point": compatibility.entryPoint },
	};
	const stage = (name: string, inputs: object) => ({
		...runtime,
		with: { ...runtime.with, stage: name, ...inputs },
	});
	const checkout = (inputs: object = {}) => ({
		uses: checkoutAction,
		with: { ...inputs, "persist-credentials": false },
	});
	const expression = (text: string) => `\${{ ${text} }}`;
	const secret = (name: string) => expression(`secrets.${name}`);
	const job = (name: string, timeout: number, definition: object) => ({
		[name]: {
			name: `${factoryJob}${name}`,
			// Fixed, since an agent's sandbox depends on how the system is set up.
			"runs-on": "ubuntu-24.04",
			"timeout-minutes": timeouts[name] ?? timeout,
			...definition,
		},
	});
	const name = "Software Factory";
	const contents = { contents: "read" };
	if (!secrets)
		return {
			name,
			on: { workflow_dispatch: {} },
			permissions: {},
			jobs: job("verify", 10, {
				permissions: contents,
				steps: [checkout(), runtime],
			}),
		};
	const isAnswered =
		"contains(fromJSON('[\"repository_dispatch\", \"workflow_run\"]'), github.event_name) || github.event.sender.type != 'Bot'";
	const handoff = Object.fromEntries(
		["base", "history", "request"].map((output) => [
			output,
			expression(`needs.decide.outputs.${output}`),
		]),
	);
	const appKeys = {
		"engineering-key": secret(secrets.engineering),
		...(secrets.review && { "review-key": secret(secrets.review) }),
	};
	return {
		name,
		// All of these run the workflow of the default branch, not a proposed one.
		on: {
			issues: { types: ["opened", "edited", "labeled", "reopened", "closed"] },
			issue_comment: { types: ["created"] },
			pull_request_target: {
				types: [
					"synchronize",
					"closed",
					// Only the review App can clear a pull request.
					...(secrets.review ? ["labeled", "unlabeled"] : []),
				],
			},
			...(waitsFor?.length && {
				workflow_run: { workflows: waitsFor, types: ["completed"] },
			}),
			repository_dispatch: { types: [workEvent] },
			schedule: [{ cron: "17 * * * *" }],
			workflow_dispatch: {},
		},
		permissions: {},
		jobs: {
			...job("decide", 20, {
				// The factory's own changes need no answer, nor does any other label of a
				// pull request.
				if: secrets.review
					? // A bot may push to a pull request that an admin cleared.
						`(${isAnswered} || contains(github.event.pull_request.labels.*.name, '${clearingLabel}')) && (github.event_name != 'pull_request_target' || !github.event.label || github.event.label.name == '${clearingLabel}')`
					: isAnswered,
				environment: trustedEnvironment,
				permissions: contents,
				outputs: Object.fromEntries(
					["trusted", "base", "history", "request", "runs"].map((output) => [
						output,
						expression(`steps.factory.outputs.${output}`),
					]),
				),
				steps: [
					checkout({
						ref: expression("github.event.repository.default_branch"),
					}),
					{
						id: "factory",
						...stage("decide", appKeys),
					},
				],
			}),
			...job("agent", 90, {
				needs: "decide",
				if: "needs.decide.outputs.request != ''",
				// Each run of an agent gets a machine of its own.
				strategy: {
					"fail-fast": false,
					matrix: { run: expression("fromJSON(needs.decide.outputs.runs)") },
				},
				environment: agentEnvironment,
				permissions: contents,
				steps: [
					stage("agent", {
						...handoff,
						run: expression("matrix.run"),
						"provider-key": secret(secrets.provider),
					}),
				],
			}),
			...job("publish", 20, {
				needs: ["decide", "agent"],
				// Also when the agent's job broke, so that its ticket is let go.
				if: "always() && needs.decide.outputs.request != ''",
				environment: trustedEnvironment,
				permissions: contents,
				steps: [
					checkout({ ref: expression("needs.decide.outputs.trusted") }),
					stage("publish", {
						...handoff,
						...appKeys,
					}),
				],
			}),
		},
	};
}

/** What the workflow of a project depends on, at one factory revision. */
export const entryPointOf = (
	factoryRoot: string,
	config: ProjectConfig,
	revision: string,
): EntryPoint => ({
	compatibility: readCompatibility(factoryRoot),
	revision,
	secrets: entryPointSecrets(config),
	waitsFor: config.checks?.workflows,
});

/** Every time limit setup writes, by the name of its job. */
export const defaultTimeouts = (entryPoint: EntryPoint) =>
	Object.fromEntries(
		Object.entries(workflow(entryPoint, { timeouts: {} }).jobs).map(
			([name, job]) => [name, job["timeout-minutes"]],
		),
	);

function parseOrNothing(text: string): unknown {
	try {
		return parse(text);
	} catch {
		return undefined;
	}
}
const adjustable = z.looseObject({
	jobs: z.record(z.string(), z.looseObject({ "timeout-minutes": minutes })),
});
const object = z.record(z.string(), z.unknown()).catch({});
/** Every step of a workflow. What does not look like one is left out. */
function stepsOf(text: string) {
	const { jobs } = object.parse(parseOrNothing(text));
	return Object.values(object.parse(jobs)).flatMap((job) =>
		z
			.array(object)
			.catch([])
			.parse(object.parse(job).steps)
			.map(({ uses, with: inputs }) => ({
				uses,
				inputs: object.parse(inputs),
			})),
	);
}
/**
 * What a workflow names as the factory's runtime: a commit, or anything else
 * that the project put there. Nothing when it does not run the factory.
 */
export function runtimeOf(text: string): string | undefined {
	return stepsOf(text)
		.flatMap(
			({ uses }) =>
				/\/actions\/runtime@(.+)$/.exec(
					typeof uses === "string" ? uses : "",
				)?.[1] ?? [],
		)
		.at(0);
}

/** The factory commit a workflow is pinned to. */
export function pinnedRevision(text: string): string | undefined {
	const found = runtimeOf(text);
	return found && /^[a-f0-9]{40}$/.test(found) ? found : undefined;
}

/**
 * What a workflow says apart from what the project may adjust, or nothing when
 * it is no workflow with such limits. Comments, formatting and the order of keys
 * do not count.
 */
export function withoutAdjustments(text: string): string | undefined {
	const { data } = adjustable.safeParse(parseOrNothing(text));
	if (!data) return undefined;
	for (const job of Object.values(data.jobs))
		delete (job as Record<string, unknown>)["timeout-minutes"];
	const sorted = (_: string, value: unknown) =>
		typeof value === "object" && value !== null && !Array.isArray(value)
			? Object.fromEntries(
					Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1)),
				)
			: value;
	try {
		return JSON.stringify(data, sorted);
	} catch {
		// It refers to itself, which setup never writes.
		return undefined;
	}
}

/** The secrets a workflow uses, whatever the configuration names today. */
export function writtenSecrets(text: string): EntryPointSecrets | undefined {
	const inputs = Object.assign(
		{},
		...stepsOf(text).map((step) => step.inputs),
	) as Record<string, unknown>;
	const [engineering, provider, review] = [
		"engineering-key",
		"provider-key",
		"review-key",
	].map(
		(input) =>
			/^\$\{\{ secrets\.([A-Z_][A-Z0-9_]*) \}\}$/.exec(
				typeof inputs[input] === "string" ? inputs[input] : "",
			)?.[1],
	);
	return engineering && provider
		? { engineering, provider, ...(review && { review }) }
		: undefined;
}

/**
 * The workflow a project gets. It only says when the factory runs, with which
 * credentials and at which revision. Everything else is in the runtime, so an
 * update changes one revision here.
 */
export const renderEntryPoint = (
	entryPoint: EntryPoint,
	adjustments: Adjustments = { timeouts: {} },
) =>
	`# Written by Software Factory. You may change the time limits. Run its setup for everything else.\n${stringify(workflow(entryPoint, adjustments))}`;

const ownComment = /^# Written by Software Factory\./;
/** Programs disagree on where such a line ends, or on what it shows. */
const ambiguous = /[^\P{Cc}\t\n]|[\u2028-\u202e\u2066-\u2069]/u;
const canHaveComment = (part: unknown) => isNode(part) || isDocument(part);
const scalarOf = (part: unknown) => (isScalar(part) ? part.value : undefined);

/** Copies the comments of one part of a workflow to the same part of another. */
function copyComments(from: unknown, to: unknown) {
	if (!canHaveComment(from) || !canHaveComment(to)) return;
	for (const place of ["commentBefore", "comment"] as const) {
		const comment = from[place];
		if (comment && !ambiguous.test(comment)) to[place] = comment;
	}
	if (isMap(from) && isMap(to))
		for (const pair of to.items) {
			const same = from.items.find(
				({ key }) => scalarOf(key) === scalarOf(pair.key),
			);
			copyComments(same?.key, pair.key);
			copyComments(same?.value, pair.value);
		}
	if (isSeq(from) && isSeq(to))
		for (const [index, item] of to.items.entries())
			copyComments(
				isScalar(item)
					? from.items.find((other) => scalarOf(other) === item.value)
					: from.items[index],
				item,
			);
}

/**
 * A workflow with what its owner noted in the one before. A comment goes only
 * when the part that it was about does.
 */
export function withCommentsOf(before: string, workflow: string) {
	const from = parseDocument(before);
	const to = parseDocument(workflow);
	if (from.errors.length) return workflow;
	copyComments(from, to);
	copyComments(from.contents, to.contents);
	// The factory's own line says what this version allows, so the old one goes.
	const lines = [to.toString(), workflow].map((text) => text.split("\n"));
	const [rest = [], [own = ""] = []] = lines;
	return [own, ...rest.filter((line) => !ownComment.test(line))].join("\n");
}

/** The time limits of a workflow, whichever factory wrote it. */
export function timeoutsOf(text: string): Adjustments["timeouts"] {
	const { data } = adjustable.safeParse(parseOrNothing(text));
	return Object.fromEntries(
		Object.entries(data?.jobs ?? {}).map(([name, job]) => [
			name,
			job["timeout-minutes"],
		]),
	);
}

/**
 * Reads what a project adjusted, or names the first other difference from the
 * workflow setup writes. There are too many ways to let a credential out of a
 * workflow to list them, so anything but a permitted change is a problem.
 */
export function readAdjustments(
	text: string,
	entryPoint: EntryPoint,
): { adjustments: Adjustments } | { problem: string } {
	let found: unknown;
	try {
		found = parse(text);
	} catch {
		return { problem: "It is not a valid workflow" };
	}
	const timeouts = timeoutsOf(text);
	const expected = parse(renderEntryPoint(entryPoint, { timeouts }));
	const place = firstDifference(expected, found);
	return place === undefined
		? { adjustments: { timeouts } }
		: { problem: `${place} is not what setup writes for this revision` };
}

function firstDifference(
	expected: unknown,
	found: unknown,
	path: string[] = [],
): string | undefined {
	if (isDeepStrictEqual(expected, found)) return undefined;
	const isParent = (value: unknown): value is Record<string, unknown> =>
		typeof value === "object" && value !== null;
	if (isParent(expected) && isParent(found))
		for (const key of new Set([
			...Object.keys(expected),
			...Object.keys(found),
		])) {
			const place = firstDifference(expected[key], found[key], [...path, key]);
			if (place !== undefined) return place;
		}
	return path.join(".") || "It";
}
