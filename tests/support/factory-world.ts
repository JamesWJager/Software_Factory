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
import { afterAll, expect } from "vitest";
import { createClient } from "../../adapters/github/src/client.js";
import type { GitHubRequest } from "../../adapters/github/src/http.js";
import {
	type Connect,
	decide,
	publish,
	runAgent,
} from "../../apps/actions/src/stages.js";
import { projectConfigSchema } from "../../packages/config/src/index.js";
import {
	type ExecutionProvider,
	type FakeStep,
	fakeProvider,
} from "../../packages/execution/src/index.js";
import {
	applyInstallation,
	planInstallation,
} from "../../packages/installation/src/index.js";
import { app, FakeGitHub, reviewApp } from "./fake-github.js";
import { permitted } from "./permitted.js";

const roots: string[] = [];
afterAll(() => {
	for (const root of roots.splice(0))
		rmSync(root, { recursive: true, force: true });
});
export function temporary() {
	const root = mkdtempSync(join(tmpdir(), "factory-actions-test-"));
	roots.push(root);
	return root;
}
export const git = (cwd: string, ...args: string[]) =>
	execFileSync(
		"git",
		[
			...["-c", "user.name=x", "-c", "user.email=x@localhost"],
			// Git would go on tidying up in the background after a commit, and its
			// short-lived files break a copy of the folder.
			...["-c", "maintenance.auto=false"],
			...args,
		],
		{ cwd, encoding: "utf8" },
	).trim();
export function write(root: string, path: string, content: string) {
	mkdirSync(dirname(join(root, path)), { recursive: true });
	writeFileSync(join(root, path), content);
}

export const factoryRoot = process.cwd();
export const factoryRevision = "f".repeat(40);
export const usage = {
	tokens: 10,
	requests: 1,
	aiCost: 0.1,
	infrastructureCost: 0,
	generatedTickets: 0,
};
export const works: FakeStep = {
	edit: { "src/a.ts": "export const a = 2;\n" },
	output: { status: "completed", title: "Fix a", description: "It is 2." },
	usage,
};
export const authorizing = {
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
export function setup(steps: FakeStep[] = [], settings: object = {}) {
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
			transport: permitted(github, purpose),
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
			// The real one gets every branch when a run compares commits.
			fetchCommit(github.branch("main") ?? "");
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
	/** Does what the factory asks itself to do, until a ticket gets here. */
	async function settle(state?: string) {
		const notes: string[] = [];
		for (;;) {
			if (state && labels()?.includes(state)) return notes;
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
	const authorize = (number = 7, viaApp?: { id: number; slug: string }) => {
		github.label(number, "ready-for-agent", "owner", "labeled", viaApp);
		const issue = structuredClone(github.issues.get(number));
		return workflow("issues", { ...authorizing, issue });
	};
	const nextWork = () => {
		const next = github.dispatches.shift();
		if (!next) throw Error("Nothing was started");
		return workflow(...dispatched(next));
	};
	/** The results of one of the factory's checks, oldest first. */
	const checks = (name: string) =>
		github.checkRuns.filter((run) => run.name === `Factory / ${name}`);
	/** GitHub reports something that has no words of its own. */
	const tell = (name: string, payload: object = {}) =>
		run(workflow(name, payload));
	/** What the factory wrote down about a ticket. */
	const records = (number: number) => github.recorded(`tickets/${number}.json`);
	/** A person merges a pull request, together with changes from elsewhere. */
	function merge(
		pull: { head: { ref: string } },
		more: Record<string, string> = {},
	) {
		const head = github.branch(pull.head.ref) ?? "";
		const { tree } = github.commits.get(head) ?? { tree: "" };
		const files = new Map(github.trees.get(tree));
		for (const [path, content] of Object.entries(more))
			files.set(path, { mode: "100644", sha: github.addBlob(content) });
		const { sha } = github.addCommit(
			github.addTree(files),
			[github.branch("main") ?? "", head],
			"Merge",
		);
		github.refs.set("refs/heads/main", sha);
		Object.assign(pull, {
			state: "closed",
			merged: true,
			merge_commit_sha: sha,
			merged_by: { login: "owner" },
		});
		return sha;
	}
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
		merge,
		labels,
		records,
		checks,
		tell,
		given,
	};
}
export const ticket = {
	title: "Raise a",
	body: "`src/a.ts` is too low.\n\n## Acceptance criteria\n- [ ] a is 2",
	labels: [{ name: "needs-triage" }],
};

export const reviewed = (...findings: object[]): FakeStep => ({
	output: { status: "reviewed", summary: "Ran the tests.", findings },
	usage,
});
export const finding = {
	severity: "major",
	path: "src/a.ts",
	line: 1,
	problem: "It is 2. See #3 and @owner.",
	evidence: "The file says 2.",
	expected: "It says 3.",
};
export const reviewing = { autonomyLevel: 3 };
/** A ticket whose change is published and waits for its reviews. */
export async function published(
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
	/** A person merges it, whatever the factory says about it. */
	const merge = (more?: Record<string, string>) => world.merge(pull, more);
	return { ...world, pull, head, push, merge };
}

/** Lets something happen right before the request with this number. */
export function before(
	{ github }: Pick<ReturnType<typeof setup>, "github">,
	count: number,
	matches: (request: GitHubRequest) => boolean,
	action: () => void,
) {
	let seen = 0;
	const probe = (request: GitHubRequest) => {
		if (matches(request) && ++seen === count) action();
		else github.failures.push(probe);
		return undefined;
	};
	github.failures.push(probe);
}
