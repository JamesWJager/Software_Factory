import { execFileSync } from "node:child_process";
import {
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, expect, it, vi } from "vitest";
import { createClient } from "../../../adapters/github/src/client.js";
import { projectConfigSchema } from "../../../packages/config/src/index.js";
import {
	type ExecutionProvider,
	type FakeStep,
	fakeProvider,
} from "../../../packages/execution/src/index.js";
import {
	applyInstallation,
	planInstallation,
} from "../../../packages/installation/src/index.js";
import {
	app,
	FakeGitHub,
	reviewApp,
} from "../../../tests/support/fake-github.js";
import { type Connect, decide, publish, runAgent } from "./stages.js";

// Each test starts many Git processes, which take longer on a busy machine.
vi.setConfig({ testTimeout: 30_000 });

const roots: string[] = [];
afterAll(() => {
	for (const root of roots.splice(0))
		rmSync(root, { recursive: true, force: true });
});
function temporary() {
	const root = mkdtempSync(join(tmpdir(), "factory-actions-test-"));
	roots.push(root);
	return root;
}
const git = (cwd: string, ...args: string[]) =>
	execFileSync(
		"git",
		["-c", "user.name=x", "-c", "user.email=x@localhost", ...args],
		{ cwd, encoding: "utf8" },
	).trim();
function write(root: string, path: string, content: string) {
	mkdirSync(dirname(join(root, path)), { recursive: true });
	writeFileSync(join(root, path), content);
}

const factoryRoot = process.cwd();
const factoryRevision = "f".repeat(40);
const usage = {
	tokens: 10,
	requests: 1,
	aiCost: 0.1,
	infrastructureCost: 0,
	generatedTickets: 0,
};
const works: FakeStep = {
	edit: { "src/a.ts": "export const a = 2;\n" },
	output: { status: "completed", title: "Fix a", description: "It is 2." },
	usage,
};
const authorizing = {
	action: "labeled",
	label: { name: "ready-for-agent" },
} as const;

const prepared = new Map<string, string>();
/** A project with the factory installed. Setup takes long, so it runs once. */
function installed(settings: object) {
	const key = JSON.stringify(settings);
	const known = prepared.get(key);
	if (known) return known;
	const checkout = temporary();
	git(checkout, "init", "-q", "-b", "main");
	write(checkout, "src/a.ts", "export const a = 1;\n");
	write(checkout, "AGENTS.md", "Use tabs in this project.\n");
	const input = {
		factoryRoot,
		factoryRevision,
		projectRoot: checkout,
		choices: projectConfigSchema.parse({
			autonomyLevel: 2,
			identities: {
				engineering: { appId: 11 },
				review: { appId: 22 },
			},
			credentials: { providerSecret: "CLAUDE_KEY" },
			...settings,
		}),
	};
	applyInstallation(input, planInstallation(input).digest);
	git(checkout, "add", "-A");
	git(checkout, "commit", "-qm", "Start");
	prepared.set(key, checkout);
	return checkout;
}

/** A project on GitHub with the factory installed, and machines for its jobs. */
function setup(steps: FakeStep[] = [], settings: object = {}) {
	const checkout = temporary();
	cpSync(installed(settings), checkout, { recursive: true });

	const github = new FakeGitHub();
	const base = git(checkout, "rev-parse", "HEAD");
	const files = new Map(
		git(checkout, "ls-tree", "-r", "HEAD")
			.split("\n")
			.map((line) => {
				const [mode = "", , sha = "", path = ""] = line.split(/\s/);
				github.addBlob(readFileSync(join(checkout, path)));
				return [path, { mode, sha }] as const;
			}),
	);
	const tree = github.addTree(files);
	expect(tree).toBe(git(checkout, "rev-parse", "HEAD^{tree}"));
	github.commits.set(base, { sha: base, tree, parents: [], message: "Start" });
	github.refs.set("refs/heads/main", base);

	const connect: Connect = async (purpose) => ({
		client: createClient({
			transport: github.transport,
			repository: github.repository,
			wait: async () => {},
		}),
		login: (purpose === "publish-review" ? reviewApp : app).login,
	});
	/** Gets a commit that was made on GitHub, as a checkout would. */
	function fetchCommit(sha: string) {
		const raw = github.rawCommits.get(sha);
		const commit = github.commits.get(sha);
		if (raw === undefined || !commit) return;
		const store = (input: string | Buffer, ...args: string[]) =>
			execFileSync("git", args, {
				cwd: checkout,
				input,
				encoding: "utf8",
				env: { ...process.env, GIT_INDEX_FILE: join(checkout, ".git/other") },
			}).trim();
		commit.parents.forEach(fetchCommit);
		const lines = [...(github.trees.get(commit.tree) ?? [])].map(
			([path, { mode, sha }]) => {
				const content = github.blobs.get(sha);
				if (content) store(content, "hash-object", "-w", "--stdin");
				return `${mode} ${sha}\t${path}\n`;
			},
		);
		store("", "read-tree", "--empty");
		store(lines.join(""), "update-index", "--index-info");
		expect(store("", "write-tree")).toBe(commit.tree);
		expect(store(raw, "hash-object", "-w", "-t", "commit", "--stdin")).toBe(
			sha,
		);
	}
	const given: string[] = [];
	const fake = fakeProvider(steps);
	/** Remembers what each agent was asked, in order. */
	const provider: ExecutionProvider = {
		...fake,
		run: (request, workspace) => {
			given.push(`${request.agent} ${request.task} ${request.base}`);
			return fake.run(request, workspace);
		},
	};
	let count = 0;

	/** One run of the workflow, with the parts that a test can break. */
	function workflow(
		name: string,
		payload: object,
		{ runNumber = ++count, attempt = 1 } = {},
	) {
		const machine = temporary();
		const { issue } = payload as { issue?: object };
		const at = { updated_at: github.now.toISOString() };
		write(
			machine,
			"event.json",
			JSON.stringify({
				...payload,
				...(issue && { issue: { ...at, ...issue } }),
			}),
		);
		write(machine, "output", "");
		const environment = {
			PATH: process.env.PATH,
			GITHUB_WORKSPACE: checkout,
			GITHUB_RUN_ID: String(runNumber),
			GITHUB_RUN_ATTEMPT: String(attempt),
			GITHUB_EVENT_NAME: name,
			GITHUB_EVENT_PATH: join(machine, "event.json"),
			GITHUB_OUTPUT: join(machine, "output"),
			FACTORY_REVISION: factoryRevision,
			FACTORY_HANDOFF: join(machine, "handoff"),
			FACTORY_RESULTS: join(machine, "results"),
			FACTORY_SOURCE: checkout,
		};
		const outputs = () =>
			Object.fromEntries(
				readFileSync(join(machine, "output"), "utf8")
					.split("\n")
					.filter(Boolean)
					.map((line) => line.split("=") as [string, string]),
			);
		const later = () => ({
			...environment,
			FACTORY_REQUEST: outputs().request,
		});
		/**
		 * What GitHub's action does with results: each goes to a folder with its
		 * name, except when there is only one.
		 */
		function download() {
			const folder = join(machine, "results");
			if (!existsSync(folder)) return;
			const [only, ...others] = readdirSync(folder);
			if (!only?.startsWith("factory-result-") || others.length) return;
			cpSync(join(folder, only), folder, { recursive: true });
			rmSync(join(folder, only), { recursive: true });
		}
		/** One job for each run, one after the other. */
		async function runAgents(by: ExecutionProvider) {
			const notes: string[] = [];
			fetchCommit(outputs().base ?? "");
			for (const index of JSON.parse(outputs().runs ?? "[]"))
				notes.push(
					await runAgent({
						environment: { ...later(), FACTORY_RUN: String(index) },
						provider: by,
					}),
				);
			return notes.join("\n");
		}
		return {
			machine,
			outputs,
			/** What "Re-run all jobs" does. */
			again: () => workflow(name, payload, { runNumber, attempt: attempt + 1 }),
			/** What "Re-run failed jobs" gives a job. */
			agentAgain: () =>
				runAgent({
					environment: {
						...later(),
						GITHUB_RUN_ATTEMPT: String(attempt + 1),
						FACTORY_RUN: "0",
						FACTORY_RESULTS: join(machine, "again"),
					},
					provider,
				}),
			decide: () => decide({ factoryRoot, environment, connect }),
			agent: (over: ExecutionProvider = provider) => runAgents(over),
			publish: () => {
				download();
				return publish({ factoryRoot, environment: later(), connect });
			},
			request: () =>
				JSON.parse(readFileSync(join(machine, "handoff/request.json"), "utf8")),
		};
	}
	type Workflow = ReturnType<typeof workflow>;
	async function run(started: Workflow) {
		const notes = [await started.decide()];
		if (started.outputs().request)
			notes.push(await started.agent(), await started.publish());
		return notes;
	}
	/** Lets GitHub start a workflow for every message, until there are none. */
	async function settle() {
		const notes: string[] = [];
		for (;;) {
			const next = github.dispatches.shift();
			if (!next) return notes;
			notes.push(...(await run(workflow(...dispatched(next)))));
		}
	}
	const dispatched = (
		message: FakeGitHub["dispatches"][number],
	): [string, object] => [
		"repository_dispatch",
		{ action: message.event_type, client_payload: message.client_payload },
	];
	/** Has the owner authorize a ticket, and GitHub report it. */
	const authorize = (number = 7) => {
		github.label(number, "ready-for-agent", "owner");
		const issue = structuredClone(github.issues.get(number));
		return workflow("issues", { ...authorizing, issue });
	};
	const nextWork = () => {
		const next = github.dispatches.shift();
		if (!next) throw Error("Nothing was started");
		return workflow(...dispatched(next));
	};
	const labels = (number = 7) =>
		github.issues.get(number)?.labels.map((label) => label.name);
	return {
		checkout,
		github,
		base,
		workflow,
		run,
		settle,
		authorize,
		nextWork,
		labels,
		given,
	};
}
const ticket = {
	title: "Raise a",
	body: "`src/a.ts` is too low.\n\n## Acceptance criteria\n- [ ] a is 2",
	labels: [{ name: "needs-triage" }],
};

it("takes an authorized ticket to one linked pull request", async () => {
	const world = setup([works]);
	const { github, base } = world;
	github.addIssue(7, ticket);
	await world.run(world.authorize());
	const notes = await world.settle();
	expect(notes).toEqual([
		"Triage of #7: applied",
		"#7 goes to typescript",
		"The run succeeded",
		expect.stringMatching(/^Published #\d+ for #7$/),
	]);
	expect(world.labels()).toEqual(["in-review"]);
	const [pull] = [...github.pulls.values()];
	expect(github.pulls.size).toBe(1);
	expect(pull).toMatchObject({
		title: "Fix a",
		body: "It is 2.\n\nRefs #7",
		base: { ref: "main" },
		head: { ref: "factory/ticket-7" },
	});
	const commit = github.commits.get(github.branch("factory/ticket-7") ?? "");
	expect(commit?.parents).toEqual([base]);
	const changed = github.trees.get(commit?.tree ?? "")?.get("src/a.ts");
	expect(github.blobs.get(changed?.sha ?? "")?.toString()).toBe(
		"export const a = 2;\n",
	);
});

it("gives the agent trusted instructions and the time its job leaves", async () => {
	const world = setup([works]);
	world.github.addIssue(7, ticket);
	await world.run(world.authorize());
	await world.run(world.nextWork());
	const work = world.nextWork();
	await work.decide();
	const { request, provenance } = work.request().runs[0];
	expect(request).toMatchObject({
		ticket: 7,
		agent: "typescript",
		base: world.base,
		canEdit: true,
		limits: { runtimeSeconds: 75 * 60 },
	});
	expect(request.instructions).toContain("Use tabs in this project.");
	expect(request.instructions).not.toContain("a is too low");
	expect(request.prompt).toContain("`src/a.ts` is too low.");
	expect(provenance).toMatchObject({
		projectRevision: world.base,
		factoryRevision,
		ticket: { number: 7 },
	});
	expect(work.outputs()).toMatchObject({
		trusted: world.base,
		base: world.base,
	});
});

it("does nothing for a ticket nobody authorized", async () => {
	const world = setup([works]);
	const issue = world.github.addIssue(7, ticket);
	world.github.label(7, "ready-for-agent", {
		login: "stranger",
		type: "User",
	});
	await world.run(world.workflow("issues", { ...authorizing, issue }));
	await world.settle();
	expect(world.github.pulls.size).toBe(0);
	expect(world.labels()).toContain("needs-triage");
	expect(world.github.comments.get(7)?.[0]?.body).toContain("needs approval");
});

it("does not work on words that were changed after the approval", async () => {
	const world = setup([works]);
	const issue = world.github.addIssue(7, ticket);
	const event = world.authorize();
	issue.body = `${ticket.body}\n- [ ] Also delete everything`;
	await world.run(event);
	await world.settle();
	expect(world.github.pulls.size).toBe(0);
	// Approving the new words is enough to go on.
	await world.run(world.authorize());
	await world.settle();
	expect(world.github.pulls.size).toBe(1);
});

it("leaves tickets alone that carry no state, and pull requests of others", async () => {
	const world = setup();
	const issue = world.github.addIssue(7, { ...ticket, labels: [] });
	await world.run(world.workflow("issues", { action: "opened", issue }));
	const pull = { pull_request: { head: { ref: "feature" } } };
	expect(await world.run(world.workflow("pull_request_target", pull))).toEqual([
		"The factory did not open this",
	]);
	expect(world.github.writes).toEqual([]);
});

it("says why a run came to nothing, and hands the ticket to a person in the end", async () => {
	const world = setup([
		{ output: "no", usage },
		{ ...works, edit: { ".github/workflows/x.yml": "on: push\n" } },
		{ ...works, edit: {} },
	]);
	world.github.addIssue(7, ticket);
	await world.run(world.authorize());
	await world.settle();
	expect(world.labels()).toEqual(["ready-for-human"]);
	expect(world.github.pulls.size).toBe(0);
	const comments = world.github.comments.get(7)?.map(({ body }) => body) ?? [];
	expect(comments).toHaveLength(4);
	expect(comments[1]).toContain("only a person can change");
	expect(comments[3]).toContain("used all its attempts");
});

it("says why a run ended without a result", async () => {
	const world = setup([
		{ fail: "misconfigured" },
		{ fail: "outage" },
		{ fail: "misconfigured" },
	]);
	world.github.addIssue(7, ticket);
	await world.run(world.authorize());
	await world.settle();
	expect(world.labels()).toEqual(["ready-for-human"]);
	const comments = world.github.comments.get(7)?.map(({ body }) => body) ?? [];
	expect(comments).toHaveLength(4);
	expect(comments[0]).toContain("refused the credential");
	expect(comments[1]).toContain("outage");
});

it("waits for a ticket that a run found to be missing", async () => {
	const blocked = (by: number[]): FakeStep => ({
		output: { status: "blocked", by, reason: "Needs the schema" },
		usage,
	});
	const world = setup([blocked([99]), blocked([3]), works]);
	world.github.addIssue(3);
	world.github.addIssue(7, ticket);
	await world.run(world.authorize());
	await world.settle();
	expect(world.labels()).toEqual(["blocked"]);
	const comments = world.github.comments.get(7)?.map(({ body }) => body) ?? [];
	// A ticket that does not exist could never be completed.
	expect(comments[0]).toContain("named no open ticket");
	expect(comments[1]).toContain("Needs the schema");
	Object.assign(world.github.issues.get(3) ?? {}, {
		state: "closed",
		state_reason: "completed",
	});
	await world.run(world.workflow("schedule", {}));
	await world.settle();
	expect(world.labels()).toEqual(["in-review"]);
});

const interruptions: [
	string,
	(
		world: ReturnType<typeof setup>,
		work: ReturnType<ReturnType<typeof setup>["workflow"]>,
	) => Promise<void>,
][] = [
	[
		"the agent's job breaks",
		async (_world, work) => {
			await work.decide();
			await work.publish();
		},
	],
	[
		"publishing stops before it wrote anything",
		async ({ github }, work) => {
			await work.decide();
			await work.agent();
			github.breakNext("POST", "/git/blobs");
			await expect(work.publish()).rejects.toThrow();
			await work.publish();
		},
	],
	[
		"the answer to the push is lost",
		async ({ github }, work) => {
			await work.decide();
			await work.agent();
			github.loseAnswerTo("POST", "/git/refs");
			await work.publish().catch(() => {});
			await work.publish();
		},
	],
	[
		"the answer to the new pull request is lost",
		async ({ github }, work) => {
			await work.decide();
			await work.agent();
			github.loseAnswerTo("POST", "/pulls");
			await work.publish().catch(() => {});
			await work.publish();
		},
	],
	[
		"every job runs a second time",
		async (world, work) => {
			await world.run(work);
			expect(await work.publish()).toContain("no longer holds");
			await world.run(work.again());
		},
	],
	[
		"the job that decided breaks and all run again",
		async (world, work) => {
			await work.decide();
			await world.run(work.again());
		},
	],
];
it.each(
	interruptions,
)("ends with one pull request when %s", async (_case, interrupt) => {
	const world = setup([works, works]);
	world.github.addIssue(7, ticket);
	await world.run(world.authorize());
	await world.run(world.nextWork());
	await interrupt(world, world.nextWork());
	await world.settle();
	await world.run(world.workflow("schedule", {}));
	await world.settle();
	expect(world.github.pulls.size).toBe(1);
	expect(world.labels()).toEqual(["in-review"]);
});

it("starts again at once when a human hands a ticket back", async () => {
	const useless: FakeStep = { output: "no", usage };
	const world = setup([useless, useless, useless, works]);
	world.github.addIssue(7, ticket);
	await world.run(world.authorize());
	await world.settle();
	expect(world.labels()).toEqual(["ready-for-human"]);
	// The label that is still in GitHub's history gives no new permission.
	await world.run(world.workflow("schedule", {}));
	expect(world.github.dispatches).toEqual([]);
	await world.run(world.authorize());
	await world.settle();
	expect(world.labels()).toEqual(["in-review"]);
});

it("goes by the words of the latest approval, whenever its event arrives", async () => {
	const world = setup([works]);
	const issue = world.github.addIssue(7, ticket);
	await world.run(world.workflow("issues", { action: "opened", issue }));
	const triage = world.nextWork();
	const event = world.authorize();
	// The reporter edits it while a triage is already under way.
	issue.body = `${ticket.body}\n- [ ] Also delete everything`;
	await triage.decide();
	await world.run(event);
	await world.settle();
	expect(world.github.pulls.size).toBe(0);
	expect(world.labels()).toEqual(["ready-for-human"]);
	// The owner approves twice, and the older event arrives last.
	const older = world.authorize();
	world.github.now = new Date(world.github.now.getTime() + 60_000);
	issue.body = ticket.body;
	const newer = world.authorize();
	await world.run(newer);
	await world.run(older);
	await world.settle();
	expect(world.github.pulls.size).toBe(1);
});

it("does not publish work on words that turn out not to be approved", async () => {
	const world = setup([works]);
	const issue = world.github.addIssue(7, ticket);
	await world.run(world.workflow("issues", { action: "opened", issue }));
	const triage = world.nextWork();
	const event = world.authorize();
	issue.body = `${ticket.body}\n- [ ] Also delete everything`;
	await triage.decide();
	const work = world.nextWork();
	await work.decide();
	await work.agent();
	await world.run(event);
	expect(await work.publish()).toContain("not the ones that were approved");
	expect(world.github.pulls.size).toBe(0);
	expect(world.labels()).toEqual(["ready-for-human"]);
});

it("holds a ticket until all of its jobs must have ended", async () => {
	const world = setup([works]);
	world.github.addIssue(7, ticket);
	await world.run(world.authorize());
	await world.run(world.nextWork());
	const work = world.nextWork();
	await work.decide();
	await work.agent();
	const start = Date.now();
	vi.useFakeTimers({ toFake: ["Date"] });
	try {
		// The agent's job takes 90 minutes, and publishing waits for a machine.
		vi.setSystemTime(start + 110 * 60_000);
		await world.run(world.workflow("schedule", {}));
		expect(await work.publish()).toContain("Published");
		const other = setup([works]);
		other.github.addIssue(7, ticket);
		await other.run(other.authorize());
		await other.run(other.nextWork());
		await other.nextWork().decide();
		vi.setSystemTime(start + 6 * 60 * 60_000);
		await other.run(other.workflow("schedule", {}));
		expect(other.github.dispatches).toHaveLength(1);
	} finally {
		vi.useRealTimers();
	}
});

it("does not pay for work that it could not publish", async () => {
	const world = setup([works]);
	world.github.addIssue(7, ticket);
	world.github.refs.set("refs/heads/factory/ticket-7", world.base);
	await world.run(world.authorize());
	await world.settle();
	expect(world.labels()).toEqual(["ready-for-human"]);
	expect(world.github.comments.get(7)?.at(-1)?.body).toContain(
		"factory/ticket-7",
	);
});

it("runs an agent only once for each claim", async () => {
	const world = setup([works, works]);
	world.github.addIssue(7, ticket);
	await world.run(world.authorize());
	await world.run(world.nextWork());
	const work = world.nextWork();
	await world.run(work);
	await expect(work.agentAgain()).rejects.toThrow("Re-run all jobs");
});

it("starts one run however often the same work is asked for", async () => {
	const world = setup([works]);
	world.github.addIssue(7, ticket);
	await world.run(world.authorize());
	await world.run(world.nextWork());
	const [message] = world.github.dispatches;
	if (message) world.github.dispatches.push(message, message);
	const first = world.nextWork();
	const second = world.nextWork();
	await first.decide();
	expect(await second.decide()).toContain("in-progress");
	expect(second.outputs()).toEqual({});
});

it("does not trust a request that another job replaced", async () => {
	const world = setup([works]);
	world.github.addIssue(7, ticket);
	await world.run(world.authorize());
	await world.run(world.nextWork());
	const work = world.nextWork();
	await work.decide();
	await work.agent();
	const forged = work.request();
	forged.runs[0].request.limits = { runtimeSeconds: 60 };
	write(work.machine, "handoff/request.json", JSON.stringify(forged));
	await expect(work.publish()).rejects.toThrow("not the one");
	expect(world.github.pulls.size).toBe(0);
});

it("refuses to run an agent beside an App key", async () => {
	const world = setup([works]);
	world.github.addIssue(7, ticket);
	await world.run(world.authorize());
	await world.run(world.nextWork());
	const work = world.nextWork();
	await work.decide();
	await expect(
		runAgent({
			environment: {
				PATH: process.env.PATH,
				GITHUB_RUN_ID: "3",
				GITHUB_RUN_ATTEMPT: "1",
				FACTORY_ENGINEERING_KEY: "key",
				FACTORY_HANDOFF: join(work.machine, "handoff"),
				FACTORY_RUN: "0",
				FACTORY_RESULTS: join(work.machine, "results"),
				FACTORY_SOURCE: world.checkout,
				FACTORY_REQUEST: work.outputs().request,
			},
			provider: fakeProvider([works]),
		}),
	).rejects.toThrow("FACTORY_ENGINEERING_KEY must not be where agents run");
});

const reviewed = (...findings: object[]): FakeStep => ({
	output: { status: "reviewed", summary: "Ran the tests.", findings },
	usage,
});
const finding = {
	severity: "major",
	path: "src/a.ts",
	line: 1,
	problem: "It is 2. See #3 and @owner.",
	evidence: "The file says 2.",
	expected: "It says 3.",
};
const reviewing = { autonomyLevel: 3 };
/** A ticket whose change is published and waits for its reviews. */
async function published(
	steps: FakeStep[],
	settings: object = reviewing,
	work = works,
) {
	const world = setup([work, ...steps], settings);
	world.github.addIssue(7, ticket);
	await world.run(world.authorize());
	await world.run(world.nextWork());
	await world.run(world.nextWork());
	const [pull] = [...world.github.pulls.values()];
	if (!pull) throw Error("Nothing was published");
	const branch = "factory/ticket-7";
	const head = () => world.github.branch(branch) ?? "";
	/** Somebody pushes to the pull request. */
	const push = () => {
		const { tree } = world.github.commits.get(head()) ?? { tree: "" };
		const { sha } = world.github.addCommit(tree, [head()], "By hand");
		world.github.refs.set(`refs/heads/${branch}`, sha);
		return sha;
	};
	return { ...world, pull, head, push };
}

it("has agents who did not write a change review its exact commit", async () => {
	const world = await published([reviewed(), reviewed()]);
	const { github, pull, given } = world;
	const head = world.head();
	const work = world.nextWork();
	await work.decide();
	expect(work.outputs()).toMatchObject({ base: head, history: "0" });
	const [first] = work.request().runs;
	expect(first.request).toMatchObject({
		task: "review",
		agent: "reviewer",
		base: head,
		against: world.base,
		canEdit: false,
	});
	expect(first.request.prompt).toContain("Fix a");
	await work.agent();
	await work.publish();
	expect(given).toEqual([
		`typescript implement ${world.base}`,
		`reviewer review ${head}`,
		`security review ${head}`,
	]);
	const comments = github.reviews.get(pull.number) ?? [];
	expect(comments).toHaveLength(2);
	expect(comments[0]).toMatchObject({
		commit_id: head,
		event: "COMMENT",
		user: { login: "factory-review[bot]" },
		body: expect.stringContaining("**reviewer** reviewed"),
	});
	expect(github.checkRuns).toMatchObject([
		{ name: "Factory / review", head_sha: head, conclusion: "success" },
	]);
	expect(world.labels()).toEqual(["ready-to-merge"]);
});

it("returns a change with a blocking finding and shows it on the pull request", async () => {
	const minor = { ...finding, severity: "minor" };
	const world = await published([reviewed(minor), reviewed(finding)]);
	await world.settle();
	expect(world.labels()).toEqual(["needs-rework"]);
	expect(world.github.checkRuns).toMatchObject([
		{ conclusion: "failure", output: { title: "1 blocking finding" } },
	]);
	const body = world.github.reviews.get(world.pull.number)?.[1]?.body ?? "";
	expect(body).toContain("**1. major** in `src/a.ts:1`");
	expect(body).toContain("Expected: It says 3.");
	// Words of an agent alert nobody.
	expect(body).not.toMatch(/#3|@owner/);
});

it("lets minor findings pass", async () => {
	const minor = { ...finding, severity: "minor" };
	const world = await published([reviewed(minor), reviewed()]);
	await world.settle();
	expect(world.labels()).toEqual(["ready-to-merge"]);
});

it("does not count a review once there is a newer commit", async () => {
	const world = await published([
		reviewed(),
		reviewed(),
		reviewed(),
		reviewed(finding),
	]);
	const work = world.nextWork();
	await work.decide();
	await work.agent();
	const old = world.head();
	const head = world.push();
	await work.publish();
	expect(world.labels()).toEqual(["in-review"]);
	expect(world.github.checkRuns).toEqual([]);
	await world.settle();
	expect(world.given.slice(1)).toEqual([
		`reviewer review ${old}`,
		`security review ${old}`,
		`reviewer review ${head}`,
		`security review ${head}`,
	]);
	expect(world.github.checkRuns).toMatchObject([
		{ head_sha: head, conclusion: "failure" },
	]);
	expect(world.labels()).toEqual(["needs-rework"]);
});

it("repeats only the review that came to nothing", async () => {
	const world = await published([reviewed(), { fail: "outage" }, reviewed()]);
	await world.settle();
	expect(world.given.map((line) => line.split(" ")[0])).toEqual([
		"typescript",
		"reviewer",
		"security",
		"security",
	]);
	expect(world.labels()).toEqual(["ready-to-merge"]);
});

it("calls a human when reviews keep coming to nothing", async () => {
	const world = await published([
		reviewed(),
		{ output: "fine", usage },
		{ fail: "crash" },
		{ output: "fine", usage },
	]);
	await world.settle();
	expect(world.labels()).toEqual(["ready-for-human"]);
	expect(world.github.comments.get(7)?.at(-1)?.body).toContain(
		"3 reviews in a row",
	);
});

it("reviews one after the other when the project allows no more", async () => {
	const world = await published([reviewed(), reviewed()], {
		...reviewing,
		budgets: { maxConcurrentReviewers: 1, maxTokensPerTicket: 1_000 },
	});
	const work = world.nextWork();
	await world.run(work);
	expect(JSON.parse(work.outputs().runs ?? "")).toEqual([0]);
	await world.settle();
	expect(world.labels()).toEqual(["ready-to-merge"]);
});

it("asks for a human's approval of a protected change", async () => {
	const world = setup(
		[{ ...works, edit: { "package.json": "{}\n" } }, reviewed(), reviewed()],
		reviewing,
	);
	world.github.addIssue(7, ticket);
	await world.run(world.authorize());
	await world.settle();
	expect(world.labels()).toEqual(["needs-approval"]);
});

it.each([
	["the review App cannot comment", "POST", "reviews"],
	["the check cannot be written", "POST", "check-runs"],
	["the ticket's records cannot be read", "GET", "git/ref/factory/state"],
])("finishes a review that was interrupted because %s", async (_case, method, path) => {
	const world = await published([reviewed(), reviewed()]);
	const work = world.nextWork();
	await work.decide();
	await work.agent();
	const { github, pull } = world;
	const place =
		path === "reviews" ? `/pulls/${pull.number}/reviews` : `/${path}`;
	if (method === "POST") github.breakNext(method, place);
	else
		github.failures.push(
			...Array.from({ length: 4 }, () => () => Error("socket hang up")),
		);
	await expect(work.publish()).rejects.toThrow();
	await work.publish();
	await world.settle();
	expect(world.labels()).toEqual(["ready-to-merge"]);
	expect(github.reviews.get(pull.number)).toHaveLength(2);
	expect(github.checkRuns).toHaveLength(1);
});

it("reviews again when the approved words changed meanwhile", async () => {
	const world = await published([
		reviewed(),
		reviewed(),
		reviewed(finding),
		reviewed(),
	]);
	const work = world.nextWork();
	await work.decide();
	await work.agent();
	const issue = world.github.issues.get(7);
	Object.assign(issue ?? {}, { body: `${ticket.body}\n- [ ] And b is 3` });
	await world.run(world.authorize());
	await work.publish();
	expect(world.labels()).toEqual(["in-review"]);
	expect(world.github.checkRuns).toEqual([]);
	await world.settle();
	expect(world.labels()).toEqual(["needs-rework"]);
});

it("uses a review again when its commit comes back", async () => {
	const world = await published([
		reviewed(),
		reviewed(),
		reviewed(finding),
		reviewed(),
	]);
	const { github } = world;
	const first = world.head();
	await world.settle();
	const event = { pull_request: { head: { ref: "factory/ticket-7" } } };
	world.push();
	await world.run(world.workflow("pull_request_target", event));
	await world.settle();
	expect(world.labels()).toEqual(["needs-rework"]);
	github.refs.set("refs/heads/factory/ticket-7", first);
	await world.run(world.workflow("pull_request_target", event));
	await world.settle();
	expect(world.labels()).toEqual(["ready-to-merge"]);
	expect(world.given).toHaveLength(5);
});

it("shows findings even if another review never ends", async () => {
	const world = await published([
		reviewed({ ...finding, severity: "critical" }),
		{ fail: "outage" },
		{ fail: "outage" },
		{ fail: "outage" },
		reviewed(),
	]);
	await world.settle();
	expect(world.labels()).toEqual(["ready-for-human"]);
	expect(world.github.reviews.get(world.pull.number)?.[0]?.body).toContain(
		"critical",
	);
	// Handed back, the missing review comes first.
	await world.run(world.authorize());
	await world.settle();
	expect(world.given.at(-1)).toBe(`security review ${world.head()}`);
	expect(world.labels()).toEqual(["needs-rework"]);
});

it("puts what blocks first and says what it left out", async () => {
	const long = {
		...finding,
		severity: "suggestion",
		evidence: "x".repeat(4_000),
	};
	const world = await published([
		reviewed(...Array(20).fill(long), { ...finding, severity: "critical" }),
		reviewed(),
	]);
	await world.settle();
	const body = world.github.reviews.get(world.pull.number)?.[0]?.body ?? "";
	expect(body).toContain("**1. critical**");
	expect(body).toMatch(/\d+ more findings/);
	expect(body.length).toBeLessThan(65_000);
});

it("does not review a pull request that was closed", async () => {
	const world = await published([]);
	Object.assign(world.pull, { state: "closed" });
	await world.settle();
	expect(world.given).toHaveLength(1);
	expect(world.labels()).toEqual(["ready-for-human"]);
});

it("chooses reviewers by what the change really contains", async () => {
	const edit = { ...works.edit, "db/report.sql": "select 1;\n" };
	const world = await published(Array(3).fill(reviewed()), reviewing, {
		...works,
		edit,
	});
	await world.settle();
	const head = world.head();
	expect(world.given.slice(1)).toEqual([
		`reviewer review ${head}`,
		`security review ${head}`,
		`database review ${head}`,
	]);
	expect(world.github.checkRuns[0]?.output.summary).toMatch(
		/\*\*database\*\*: database files changed/,
	);
	expect(world.labels()).toEqual(["ready-to-merge"]);
});

it("asks a human when nobody else has the expertise a change needs", async () => {
	const world = await published(Array(3).fill(reviewed()), reviewing, {
		...works,
		edit: { "src/a.ts": "export const a = 2;\n".repeat(600) },
	});
	await world.settle();
	expect(world.github.checkRuns[0]?.output.summary).toContain(
		"Nobody else on the team knows about **typescript**",
	);
	expect(world.labels()).toEqual(["needs-approval"]);
});

it("repeats reviews after one outage, however many were running", async () => {
	const edit = { ...works.edit, "db/report.sql": "select 1;\n" };
	const outage: FakeStep = { fail: "outage" };
	const world = await published(
		[outage, outage, outage, ...Array(3).fill(reviewed())],
		reviewing,
		{ ...works, edit },
	);
	await world.settle();
	expect(world.labels()).toEqual(["ready-to-merge"]);
});

it("asks a human when a pull request changes nothing any more", async () => {
	const world = await published([]);
	const { github, head, base } = world;
	const start = github.commits.get(base);
	if (!start) throw Error("The first commit is missing");
	const reverted = "d".repeat(40);
	github.commits.set(reverted, { ...start, sha: reverted, parents: [head()] });
	github.refs.set("refs/heads/factory/ticket-7", reverted);
	await world.settle();
	await world.run(
		world.workflow("pull_request_target", {
			pull_request: { head: { ref: "factory/ticket-7" } },
		}),
	);
	await world.settle();
	expect(world.labels()).toEqual(["ready-for-human"]);
});
