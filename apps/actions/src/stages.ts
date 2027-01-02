import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	appendFileSync,
	existsSync,
	mkdirSync,
	readFileSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { checkPublisher } from "../../../adapters/github/src/checks.js";
import { proposals } from "../../../adapters/github/src/clearances.js";
import {
	askingBeforeWrites,
	type GitHubClient,
} from "../../../adapters/github/src/client.js";
import { readEvent, workStarter } from "../../../adapters/github/src/events.js";
import { gateReader } from "../../../adapters/github/src/gate.js";
import { issueTracker } from "../../../adapters/github/src/issues.js";
import { pullRequests } from "../../../adapters/github/src/pulls.js";
import { reviewPublisher } from "../../../adapters/github/src/reviews.js";
import { ruleReader } from "../../../adapters/github/src/rules.js";
import { stateStore } from "../../../adapters/github/src/state.js";
import { readVariable } from "../../../adapters/github/src/variables.js";
import {
	type Gate,
	ticketOrchestrator,
} from "../../../packages/claims/src/index.js";
import {
	loadProjectConfig,
	type ProjectConfig,
} from "../../../packages/config/src/index.js";
import { mergeDecision } from "../../../packages/contracts/src/index.js";
import {
	defaultTimeouts,
	entryPointOf,
	readAdjustments,
	workflowPath,
} from "../../../packages/distribution/src/index.js";
import {
	type ExecutionProvider,
	execute,
	reportFile,
} from "../../../packages/execution/src/index.js";
import { configPath } from "../../../packages/installation/src/index.js";
import { assembleInstructions } from "../../../packages/instructions/src/index.js";
import {
	attemptOf,
	gateCheck,
	type Handoff,
	handoffSchema,
	judgeChecks,
	runnableTasks,
	ticketPipeline,
} from "../../../packages/pipeline/src/index.js";
import { resolveProjectTeam } from "../../../packages/registry/src/index.js";
import {
	HeldBack,
	type MayStart,
	type MayWork,
	switchKeeper,
} from "../../../packages/switches/src/index.js";
import {
	type Verdict,
	validateRun,
} from "../../../packages/validation/src/index.js";

export type Environment = Record<string, string | undefined>;
type Connection = { client: GitHubClient; login: string };
/** Gets access to the project for one purpose, or fails. */
export type Connect = (
	purpose:
		| "manage-tickets"
		| "publish-change"
		| "publish-review"
		| "read-results"
		| "read-switches",
) => Promise<Connection>;

/** Variables with a key that no job with an agent in it may hold. */
export const trustedSecrets = ["FACTORY_ENGINEERING_KEY", "FACTORY_REVIEW_KEY"];
export const providerSecret = "FACTORY_PROVIDER_KEY";
const requestFile = "request.json";
const minute = 60;
/** Time an agent's job needs before and after the run itself. */
const overhead = 15 * minute;
/** Time GitHub may take to find machines for the jobs. */
const waiting = 60 * minute;

function required(environment: Environment, name: string) {
	const value = environment[name];
	if (!value) throw Error(`${name} is not set`);
	return value;
}
const headOf = (directory: string) =>
	execFileSync("git", ["rev-parse", "HEAD"], {
		cwd: directory,
		encoding: "utf8",
	}).trim();
const digest = (text: string) =>
	createHash("sha256").update(text).digest("hex");

type Switches = { mayWork: MayWork; mayStart: MayStart };

/**
 * Does the work of a trusted stage for as long as the switches let it. The log
 * then says what was held back, and why. A person who turned something off gets
 * no failed job for it. A switch that cannot be read, or has a value that means
 * nothing, needs somebody to look.
 */
async function whileOn(
	connect: Connect,
	work: (switches: Switches) => Promise<{ note: string; handoff?: Handoff }>,
): Promise<string> {
	let connection: ReturnType<Connect> | undefined;
	const keeper = switchKeeper(async (name) => {
		connection ??= connect("read-switches");
		return readVariable((await connection).client, name);
	});
	/** Adds why something was held back, unless the words say so already. */
	const withReasons = (said: string) =>
		[
			said,
			...keeper
				.refusals()
				.map(({ message }) => message)
				.filter((message) => !said.includes(message)),
		].join("\n");
	let done: Awaited<ReturnType<typeof work>>;
	try {
		done = await work(keeper);
	} catch (error) {
		// Anything else went wrong by itself, also if the factory is off by now.
		if (!(error instanceof HeldBack)) {
			if (!keeper.refusals().length) throw error;
			const message = error instanceof Error ? error.message : String(error);
			throw Error(withReasons(message), { cause: error });
		}
		done = { note: error.message };
	}
	const text = withReasons(done.note);
	const isDeliberate = keeper
		.refusals()
		.every(({ reason }) => reason === "off");
	// A failed job would keep the agents of other work from starting.
	if (isDeliberate || done.handoff) return text;
	throw Error(text);
}

/** Everything the trusted stages share, built from the trusted checkout. */
async function prepare(
	options: {
		factoryRoot: string;
		environment: Environment;
		connect: Connect;
	},
	{ mayWork, mayStart }: Switches,
) {
	const { factoryRoot, environment } = options;
	const asking = ({ client, login }: Connection) => ({
		client: askingBeforeWrites(client, mayWork),
		login,
	});
	const connect: Connect = async (purpose) =>
		asking(await options.connect(purpose));
	const projectRoot = required(environment, "GITHUB_WORKSPACE");
	const factoryRevision = required(environment, "FACTORY_REVISION");
	const config = loadProjectConfig(join(projectRoot, configPath));
	// The orchestrator itself asks before it saves, apart from the end of a run.
	const records = await options.connect("manage-tickets");
	const tickets = asking(records);
	const changes = await connect("publish-change");
	const team = resolveProjectTeam(factoryRoot, projectRoot, config);
	/** An agent can leave the team while its work is still open. */
	const nameOf = (agent: string) =>
		team.agents.find(({ id }) => id === agent)?.name ?? agent;
	const tracker = issueTracker(
		tickets.client,
		tickets.login,
		config.authorization?.viaApps,
	);
	const baseBranch = await changes.client.defaultBranch();
	const pulls = pullRequests(changes.client, {
		self: changes.login,
		baseBranch,
		nameOf,
	});
	const reviews = await reviewsBy(connect, config, baseBranch);
	// What people are shown decides nothing, so changing it reopens no decision.
	const { showCosts: _, ...rules } = config;
	const base = headOf(projectRoot);
	const pipeline = ticketPipeline({
		config,
		team: team.agents,
		required: team.required,
		reviews,
		factory: ticketOrchestrator({
			config,
			store: stateStore(records.client),
			mayWork,
			mayStart,
			tracker,
			pulls,
			gate: reviews?.gate,
			policy: digest(JSON.stringify([rules, team])),
			schedule: workStarter(tickets.client, runnableTasks),
		}),
		mayWork,
		mayStart,
		tracker,
		pulls,
		proposals: proposals(changes.client, {
			factory: [changes.login, ...(reviews ? [reviews.login] : [])],
			baseBranch,
		}),
		rule: ruleReader(changes.client, baseBranch),
		results: {
			// Only verification needs this access, so only it can fail for want of it.
			async checks(...about) {
				const { client } = await connect("read-results");
				const reader = gateReader(client, { apps: appsOf(config) });
				return reader.checks(...about);
			},
		},
		assemble: (task) =>
			assembleInstructions({
				...task,
				factoryRoot,
				projectRoot,
				projectRevision: base,
				factoryRevision,
				config,
			}),
		base,
		times: timesOf(factoryRoot, projectRoot, config, factoryRevision),
		nameOf,
	});
	return { pipeline, config, base };
}

/** The factory's Apps. What they say about a commit is no proof. */
const appsOf = ({ identities }: ProjectConfig) =>
	[identities.engineering, identities.review].flatMap(
		(identity) => identity?.appId ?? [],
	);

/** What the review App does, if the project has one. */
async function reviewsBy(
	connect: Connect,
	config: ProjectConfig,
	defaultBranch: string,
) {
	const { review } = config.identities;
	if (!review) return undefined;
	const { client, login } = await connect("publish-review");
	const { publish: check, evidence } = checkPublisher(client, {
		appId: review.appId,
	});
	const { checks, people, pushedAt, isHeldBack } = gateReader(client, {
		apps: appsOf(config),
	});
	const gate: Gate = {
		show: ({ head, evidence, decidedAt, ...decision }) =>
			check({
				head,
				name: mergeDecision,
				evidence,
				decidedAt,
				...gateCheck(
					{ head, evidence, decidedAt, ...decision },
					...([config, defaultBranch] as const),
				),
			}),
		async read(pullRequest, head) {
			const { allowMerge, passed, skipped } = judgeChecks(
				config,
				await checks(head),
			);
			const { approvedBy, objections } = await people(pullRequest, head);
			return {
				checksHold: allowMerge,
				passed,
				isProven: passed.length > 0 && !skipped.length,
				approvedBy,
				isDisputed: objections.length > 0,
			};
		},
	};
	return {
		login,
		publish: reviewPublisher(client, { self: login }).publish,
		check,
		evidence,
		checks,
		people,
		pushedAt,
		isHeldBack,
		gate,
	};
}

/** How long an agent may work, and how long its ticket is held for it. */
function timesOf(
	factoryRoot: string,
	projectRoot: string,
	config: ProjectConfig,
	revision: string,
) {
	const entryPoint = entryPointOf(factoryRoot, config, revision);
	const read = readAdjustments(
		readFileSync(join(projectRoot, workflowPath), "utf8"),
		entryPoint,
	);
	if ("problem" in read) throw Error(`${workflowPath}: ${read.problem}`);
	const { agent = 0, publish = 0 } = {
		...defaultTimeouts(entryPoint),
		...read.adjustments.timeouts,
	};
	const runtimeSeconds = agent * minute - overhead;
	if (runtimeSeconds < minute)
		throw Error(
			`${workflowPath}: the agent's job needs more than ${overhead / minute} minutes`,
		);
	return {
		runtimeSeconds,
		holdSeconds: (agent + publish) * minute + waiting,
	};
}

/**
 * Reads the request a trusted job made. A job with an agent in it can replace
 * files that jobs exchange, but not the outputs of an earlier job, so the
 * digest from there decides.
 */
function readHandoff(environment: Environment): Handoff {
	const text = readFileSync(
		join(required(environment, "FACTORY_HANDOFF"), requestFile),
		"utf8",
	);
	if (digest(text) !== required(environment, "FACTORY_REQUEST"))
		throw Error("The request is not the one the first job made");
	return handoffSchema.parse(JSON.parse(text));
}

/** Every attempt of a workflow is a run of its own, and is paid for. */
const runIdOf = (environment: Environment) =>
	`actions-${required(environment, "GITHUB_RUN_ID")}-${required(environment, "GITHUB_RUN_ATTEMPT")}`;

/** Decides what an event calls for and prepares a run of an agent if needed. */
export async function decide(options: {
	factoryRoot: string;
	environment: Environment;
	connect: Connect;
}): Promise<string> {
	const { environment } = options;
	const event = readEvent(
		required(environment, "GITHUB_EVENT_NAME"),
		JSON.parse(
			readFileSync(required(environment, "GITHUB_EVENT_PATH"), "utf8"),
		),
	);
	if (event.kind === "ignored") return event.reason;
	return whileOn(options.connect, async (switches) => {
		await switches.mayWork();
		const { pipeline, base } = await prepare(options, switches);
		const answer = await pipeline.handle(event, runIdOf(environment));
		const { handoff } = answer;
		if (handoff) {
			const directory = required(environment, "FACTORY_HANDOFF");
			const text = JSON.stringify(handoff);
			mkdirSync(directory, { recursive: true });
			writeFileSync(join(directory, requestFile), text);
			appendFileSync(
				required(environment, "GITHUB_OUTPUT"),
				Object.entries(outputsFor(handoff, base, text))
					.map(([name, value]) => `${name}=${value}\n`)
					.join(""),
			);
		}
		return answer;
	});
}

/** What the jobs after this one need before they can read the request. */
function outputsFor({ runs }: Handoff, trusted: string, text: string) {
	const { base, against } = runs[0]?.request ?? {};
	return {
		trusted,
		base,
		// Comparing needs an older commit too, and nobody knows how old it is.
		history: against === undefined ? 1 : 0,
		request: digest(text),
		runs: JSON.stringify(runs.map((_, index) => index)),
	};
}

/** The folder for the result of one run, by its place in the request. */
const resultOf = (environment: Environment, index: number) =>
	join(required(environment, "FACTORY_RESULTS"), `factory-result-${index}`);

/**
 * Where the result of a run arrived. GitHub's action gives each result a folder,
 * but puts it beside them when it finds only one.
 */
function arrivedAt(environment: Environment, { runs }: Handoff, index: number) {
	const own = resultOf(environment, index);
	const only = required(environment, "FACTORY_RESULTS");
	const path = join(only, reportFile);
	if (existsSync(own) || !existsSync(path)) return own;
	if (runs.length === 1) return only;
	const report = z
		.object({ runId: z.string() })
		.safeParse(parseOrNothing(readFileSync(path, "utf8")));
	return report.data?.runId === runs[index]?.request.runId ? only : own;
}
function parseOrNothing(text: string): unknown {
	try {
		return JSON.parse(text);
	} catch {
		return undefined;
	}
}

/** Runs the agent. Nothing here can reach GitHub. */
export async function runAgent(options: {
	environment: Environment;
	provider: ExecutionProvider;
}): Promise<string> {
	const { environment, provider } = options;
	const index = Number(required(environment, "FACTORY_RUN"));
	const request = readHandoff(environment).runs[index]?.request;
	if (!request) throw Error(`There is no run ${index} in the request`);
	if (attemptOf(request.runId).id !== runIdOf(environment))
		throw Error(
			'This run has ended, and another one would not be counted. Use "Re-run all jobs" instead',
		);
	const output = resultOf(environment, index);
	mkdirSync(output, { recursive: true });
	const report = await execute({
		provider,
		request,
		source: required(environment, "FACTORY_SOURCE"),
		output,
		environment,
		forbiddenSecrets: trustedSecrets,
	});
	return `The run ${report.outcome}${report.reason ? `: ${report.reason}` : ""}`;
}

/** Checks what the agents' jobs left, publishes what it may, and ends the runs. */
export async function publish(options: {
	factoryRoot: string;
	environment: Environment;
	connect: Connect;
}): Promise<string> {
	const { environment } = options;
	const handoff = readHandoff(environment);
	return whileOn(options.connect, async (switches) => {
		const { pipeline, config } = await prepare(options, switches);
		const verdicts: Verdict[] = [];
		for (const [index, { request }] of handoff.runs.entries()) {
			const output = arrivedAt(environment, handoff, index);
			// The job for this run may have ended without leaving anything.
			mkdirSync(output, { recursive: true });
			verdicts.push(
				await validateRun({
					output,
					source: required(environment, "FACTORY_SOURCE"),
					request,
					config,
				}),
			);
		}
		return { note: await pipeline.publish(handoff, verdicts) };
	});
}
