import { execFileSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { createClient } from "../../../adapters/github/src/client.js";
import { pullRequests } from "../../../adapters/github/src/pulls.js";
import { app, FakeGitHub } from "../../../tests/support/fake-github.js";
import { projectConfigSchema } from "../../config/src/index.js";
import {
	type ExecutionRequest,
	execute,
	fakeProvider,
} from "../../execution/src/index.js";
import { validateRun } from "./index.js";

// Each test starts many Git processes, which take longer on a busy machine.
vi.setConfig({ testTimeout: 30_000 });

const roots: string[] = [];
afterAll(() => {
	for (const root of roots.splice(0))
		rmSync(root, { recursive: true, force: true });
});
function temporary() {
	const root = mkdtempSync(join(tmpdir(), "factory-validation-test-"));
	roots.push(root);
	return root;
}
const git = (cwd: string, ...args: string[]) =>
	execFileSync(
		"git",
		["-c", "user.name=x", "-c", "user.email=x@localhost", ...args],
		{ cwd, encoding: "utf8" },
	).trim();
function write(root: string, path: string, content: string | Buffer) {
	mkdirSync(dirname(join(root, path)), { recursive: true });
	writeFileSync(join(root, path), content);
}

const usage = {
	tokens: 10,
	requests: 1,
	aiCost: 0.1,
	infrastructureCost: 0,
	generatedTickets: 0,
};
const answer = {
	status: "completed",
	title: "Fix rounding",
	description: "Rounds once.",
} as const;
const report = {
	version: 1,
	runId: "run-1",
	outcome: "succeeded",
	usage,
	answer,
	hasChange: true,
};

/** A project, and a place where a job that nobody trusts left its results. */
function setup() {
	const source = temporary();
	git(source, "init", "-q", "-b", "main");
	write(source, "src/a.ts", "a\n");
	write(source, "src/old.ts", "old\n");
	write(source, "run.sh", "true\n");
	write(source, ".github/workflows/ci.yml", "on: push\n");
	symlinkSync("src/a.ts", join(source, "link"));
	git(source, "add", "-A");
	git(source, "commit", "-qm", "Start");
	const base = git(source, "rev-parse", "HEAD");
	const output = temporary();
	const agent = temporary();
	git(agent, "clone", "-q", source, ".");
	const request: ExecutionRequest = {
		version: 1,
		runId: "run-1",
		ticket: 7,
		task: "implement",
		agent: "typescript",
		base,
		canEdit: true,
		instructions: "Be careful.",
		prompt: "Fix it.",
		limits: { runtimeSeconds: 60, tokens: 100 },
	};
	const leave = (value: unknown = report) =>
		write(
			output,
			"report.json",
			typeof value === "string" ? value : JSON.stringify(value),
		);
	const bundle = (...args: string[]) =>
		git(
			agent,
			"bundle",
			"create",
			"-q",
			join(output, "change.bundle"),
			...args,
		);
	/** Commits what the agent's folder holds and hands it over. */
	const propose = (edit: (root: string) => void) => {
		edit(agent);
		git(agent, "add", "-A");
		git(agent, "commit", "-qm", "Work");
		bundle("HEAD", `^${base}`);
		leave();
	};
	const validate = (
		over: { request?: Partial<ExecutionRequest>; config?: object } = {},
	) =>
		validateRun({
			output,
			source,
			request: { ...request, ...over.request },
			config: projectConfigSchema.parse(over.config ?? {}),
		});
	return {
		source,
		base,
		output,
		agent,
		request,
		leave,
		bundle,
		propose,
		validate,
	};
}

it("accepts a change and says exactly what it contains", async () => {
	const { base, agent, propose, validate } = setup();
	const picture = Buffer.from([0, 255, 1, 254]);
	propose((root) => {
		write(root, "src/a.ts", "a\nb\n");
		write(root, "new/b.png", picture);
		rmSync(join(root, "src/old.ts"));
		rmSync(join(root, "link"));
		chmodSync(join(root, "run.sh"), 0o755);
	});
	const verdict = await validate();
	expect(verdict).toEqual({
		status: "accepted",
		disputes: [],
		settlement: { runId: "run-1", outcome: "succeeded", usage },
		title: "Fix rounding",
		description: "Rounds once.",
		size: { files: 5, lines: 3 },
		conflicts: [],
		approval: { approvalRequired: false, reasons: [] },
		change: {
			base,
			tree: git(agent, "rev-parse", "HEAD^{tree}"),
			files: [
				{ path: "link", mode: "100644", content: null },
				{ path: "new/b.png", mode: "100644", content: picture },
				{ path: "run.sh", mode: "100755", content: Buffer.from("true\n") },
				{ path: "src/a.ts", mode: "100644", content: Buffer.from("a\nb\n") },
				{ path: "src/old.ts", mode: "100644", content: null },
			],
		},
	});
});

it("publishes what a run made, and nothing it refused", async () => {
	const { source, base, request, validate, output } = setup();
	const github = new FakeGitHub();
	const files = new Map(
		git(source, "ls-tree", "-r", "HEAD")
			.split("\n")
			.map((line) => {
				const [mode = "", , sha = "", path = ""] = line.split(/\s/);
				const content = execFileSync("git", ["cat-file", "blob", sha], {
					cwd: source,
				});
				github.addBlob(content.toString());
				return [path, { mode, sha }] as const;
			}),
	);
	const start = github.addCommit(github.addTree(files), [], "Start").sha;
	github.refs.set("refs/heads/main", start);
	const pulls = pullRequests(
		createClient({ transport: github.transport, repository: "acme/shop" }),
		{ self: app.login, baseBranch: "main" },
	);
	await execute({
		provider: fakeProvider([
			{
				edit: { "src/a.ts": "b\n" },
				output: answer,
				usage,
			},
		]),
		request,
		source,
		output,
		environment: { PATH: process.env.PATH },
		forbiddenSecrets: [],
	});
	const verdict = await validate();
	if (verdict.status !== "accepted") throw Error(JSON.stringify(verdict));
	expect(verdict.change.base).toBe(base);
	const { head } = await pulls.publish({
		record: { ticket: 7 },
		runId: "run-1",
		agent: "typescript",
		title: verdict.title,
		description: verdict.description,
		// The stand-in for GitHub names its commits in its own way.
		change: { ...verdict.change, base: start },
	});
	expect(github.commits.get(head)?.tree).toBe(verdict.change.tree);
});

describe("refuses", () => {
	const refused = async (
		validate: ReturnType<typeof setup>["validate"],
		reason: string | RegExp,
		over = {},
	) =>
		expect(await validate(over)).toEqual({
			status: "rejected",
			settlement: expect.objectContaining({
				runId: "run-1",
				outcome: "rejected",
			}),
			reason: expect.stringMatching(reason),
		});

	it.each<[string, unknown, string]>([
		["no JSON", "{", "form"],
		["other fields", { ...report, approved: true }, "form"],
		["another run", { ...report, runId: "run-2" }, "another run"],
		["no answer", { ...report, answer: undefined }, "without an answer"],
		[
			"a change that is not there",
			{ ...report, hasChange: false },
			"without a change",
		],
		[
			"more use than was allowed",
			{ ...report, usage: { ...usage, tokens: 101 } },
			"used up the tokens",
		],
		["a huge report", `"${"x".repeat(1_100_000)}"`, "form"],
		[
			"a ticket that waits for itself",
			{
				...report,
				hasChange: false,
				answer: { status: "blocked", by: [7], reason: "x" },
			},
			"itself",
		],
	])("a report with %s", async (_case, value, reason) => {
		const { propose, leave, validate } = setup();
		propose((root) => write(root, "src/a.ts", "b\n"));
		leave(value);
		await refused(validate, reason);
	});

	it("files nobody asked for", async () => {
		const { propose, output, validate } = setup();
		propose((root) => write(root, "src/a.ts", "b\n"));
		write(output, "extra.sh", "true");
		await refused(validate, "extra.sh");
	});

	it("links in place of its files", async () => {
		const { propose, output, validate } = setup();
		propose((root) => write(root, "src/a.ts", "b\n"));
		const elsewhere = temporary();
		for (const name of ["report.json", "change.bundle"]) {
			renameSync(join(output, name), join(elsewhere, name));
			symlinkSync(join(elsewhere, name), join(output, name));
			await refused(validate, name);
			rmSync(join(output, name));
			renameSync(join(elsewhere, name), join(output, name));
		}
	});

	it.each<[string, (project: ReturnType<typeof setup>) => void, string]>([
		[
			"another base",
			({ agent, base, bundle }) => {
				git(agent, "commit", "--allow-empty", "-qm", "Mine");
				write(agent, "src/a.ts", "b\n");
				git(agent, "commit", "-qam", "Work");
				bundle("HEAD", `^${base}`);
			},
			"directly on",
		],
		[
			"no base at all",
			({ agent, bundle }) => {
				git(agent, "checkout", "-q", "--orphan", "other");
				git(agent, "commit", "-qm", "Mine");
				bundle("HEAD");
			},
			"directly on",
		],
		[
			"several heads",
			({ agent, base, bundle }) => {
				git(agent, "commit", "--allow-empty", "-qm", "Mine");
				bundle("HEAD", "refs/heads/main", `^${base}`);
			},
			"one commit",
		],
		[
			"nothing in it",
			({ agent, base, bundle }) => {
				git(agent, "commit", "--allow-empty", "-qm", "Mine");
				bundle("HEAD", `^${base}`);
			},
			"changes nothing",
		],
		[
			"a history nobody has",
			({ agent, bundle }) => {
				git(agent, "commit", "--allow-empty", "-qm", "Hidden");
				write(agent, "src/a.ts", "b\n");
				git(agent, "commit", "-qam", "Work");
				bundle("HEAD", "^HEAD~1");
			},
			"cannot be read",
		],
		[
			"a pointer to another repository",
			({ output, source }) =>
				write(output, "change.bundle", `gitdir: ${source}/.git\n`),
			"cannot be read",
		],
		[
			"damage",
			({ output }) => {
				const path = join(output, "change.bundle");
				writeFileSync(path, readFileSync(path).subarray(0, -30));
			},
			"cannot be read",
		],
		[
			"no file",
			({ output }) => rmSync(join(output, "change.bundle")),
			"change.bundle",
		],
	])("a change with %s", async (_case, spoil, reason) => {
		const project = setup();
		const { agent, base, bundle, leave } = project;
		// Something valid, for the cases that spoil it.
		git(agent, "checkout", "-q", "-b", "valid");
		write(agent, "src/a.ts", "b\n");
		git(agent, "commit", "-qam", "Work");
		bundle("HEAD", `^${base}`);
		leave();
		git(agent, "checkout", "-q", "main");
		spoil(project);
		await refused(project.validate, reason);
	});

	it.each<[string, (root: string) => void, string]>([
		[
			"a link",
			(root) => symlinkSync("/etc/passwd", join(root, "src/b.ts")),
			"src/b.ts is a link",
		],
		[
			"another repository",
			(root) => {
				const other = join(root, "vendor");
				mkdirSync(other);
				git(other, "init", "-q");
				git(other, "commit", "--allow-empty", "-qm", "x");
			},
			"vendor is another repository",
		],
		[
			"a workflow",
			(root) => write(root, ".github/workflows/x.yml", "on: push"),
			"only a person can change",
		],
		[
			"a removed workflow",
			(root) => rmSync(join(root, ".github/workflows/ci.yml")),
			"only a person can change",
		],
		[
			"a workflow in other letters",
			(root) => write(root, ".GitHub/Workflows/x.yml", "on: push"),
			"only a person can change",
		],
		[
			"a name that hides something",
			(root) => write(root, "src/a\u202e.ts", ""),
			"cannot be shown",
		],
		[
			"a line break in a name",
			(root) => write(root, "src/a\nb.ts", ""),
			"cannot be shown",
		],
		[
			"a name that differs only in case",
			(root) => write(root, "src/A.ts", ""),
			"src/A.ts and src/a.ts",
		],
		[
			"a folder that differs only in case",
			(root) => write(root, "SRC/b.ts", ""),
			"SRC and src",
		],
		[
			"code that Git takes for binary",
			(root) => write(root, "src/a.ts", `/*\0*/${"x()\n".repeat(900)}`),
			"903 lines",
		],
	])("a change that contains %s", async (_case, edit, reason) => {
		const { propose, validate } = setup();
		propose(edit);
		await refused(validate, reason);
	});

	it("a change that is larger than the project allows", async () => {
		const { propose, validate } = setup();
		propose((root) => {
			write(root, "src/a.ts", "1\n2\n3\n");
			write(root, "src/b.ts", "1\n");
		});
		// One line goes and four come.
		const medium = (files: number, lines: number) => ({
			config: {
				complexity: {
					trivial: { files: 1, lines: 1 },
					small: { files: 1, lines: 1 },
					medium: { files, lines },
				},
			},
		});
		expect((await validate(medium(2, 5))).status).toBe("accepted");
		await refused(validate, "more than the 1 files", medium(1, 5));
		await refused(validate, "5 lines", medium(2, 4));
	});

	/** Writes a tree that Git itself would not, and hands it over. */
	const forge = (
		project: ReturnType<typeof setup>,
		entries: (blob: string, folder: string) => [string, string][],
	) => {
		const { agent, base, leave, bundle } = project;
		const hash = (type: string, content: Buffer) =>
			execFileSync(
				"git",
				["hash-object", "-w", "--literally", "-t", type, "--stdin"],
				{ cwd: agent, input: content, encoding: "utf8" },
			).trim();
		const blob = hash("blob", Buffer.from("x"));
		const empty = hash("tree", Buffer.alloc(0));
		const old = git(agent, "ls-tree", base)
			.split("\n")
			.map((line): [string, string] => {
				const [mode = "", , sha = "", name = ""] = line.split(/\s/);
				return [`${mode.replace(/^0/, "")} ${name}`, sha];
			});
		const tree = hash(
			"tree",
			Buffer.concat(
				[...old, ...entries(blob, empty)].flatMap(([name, sha]) => [
					Buffer.from(`${name}\0`),
					Buffer.from(sha, "hex"),
				]),
			),
		);
		const commit = git(agent, "commit-tree", tree, "-p", base, "-m", "x");
		git(agent, "update-ref", "--no-deref", "HEAD", commit);
		bundle("HEAD", `^${base}`);
		leave();
	};
	it.each<[string, Parameters<typeof forge>[1]]>([
		["a path out of the project", (blob) => [["100644 ../x", blob]]],
		["a path into Git's own data", (blob) => [["100644 .GIT", blob]]],
		[
			"two files of one name",
			(blob) => [
				["100644 z", blob],
				["100644 z", blob],
			],
		],
		["files out of order", (blob) => [["100644 a", blob]]],
		["an odd mode", (blob) => [["100664 z", blob]]],
		[
			"a hidden empty folder",
			(blob, empty) => [
				["100644 y", blob],
				["40000 z", empty],
			],
		],
	])("a tree with %s", async (_case, entries) => {
		const project = setup();
		forge(project, entries);
		await refused(project.validate, "cannot be read");
	});

	it("a small change that unfolds into endless folders", async () => {
		const project = setup();
		const { agent } = project;
		forge(project, (_blob, empty) => {
			let folder = empty;
			for (let depth = 0; depth < 12; depth++)
				folder = execFileSync("git", ["mktree"], {
					cwd: agent,
					input: Array.from(
						{ length: 10 },
						(_, i) => `040000 tree ${folder}\t${i}\n`,
					).join(""),
					encoding: "utf8",
				}).trim();
			return [["40000 z", folder]];
		});
		await refused(project.validate, "folders", {
			config: {
				complexity: {
					trivial: { files: 1 },
					small: { files: 1 },
					medium: { files: 2 },
				},
			},
		});
	});

	it("a change from a run that had no right to make one", async () => {
		const { propose, validate } = setup();
		propose((root) => write(root, "src/a.ts", "b\n"));
		await refused(validate, "not allowed to change", {
			request: { canEdit: false },
		});
	});
});

it("accepts unusual but legitimate changes", async () => {
	const { source, agent, propose, validate } = setup();
	propose((root) => {
		// A file takes the place of a folder, and a folder that of a file.
		rmSync(join(root, "src"), { recursive: true });
		write(root, "src", "one file\n");
		rmSync(join(root, "run.sh"));
		write(root, "run.sh/index.ts", "x\n");
		write(root, "app/(shop)/[id]/page.tsx", "x\r\n");
		write(root, "-dash 'and' \"quote\".txt", "no line break");
		write(root, "\u{1f469}\u{1f3fd}\u200d\u{1f4bb}.md", "");
		write(root, "logo.png", Buffer.from("\0\n".repeat(2_000)));
	});
	const verdict = await validate();
	if (verdict.status !== "accepted") throw Error(verdict.reason);
	expect(verdict.change.files.map(({ path }) => path)).toContain("src");
	expect(verdict.change.tree).toBe(git(agent, "rev-parse", "HEAD^{tree}"));
	expect(verdict.size).toEqual({ files: 9, lines: 7 });
	expect(git(source, "status", "--porcelain")).toBe("");
});

it("lets a project keep names that differ only in case", async () => {
	const project = setup();
	const { source, agent, bundle, leave } = project;
	write(source, "SRC/a.ts", "a\n");
	git(source, "add", "-A");
	git(source, "commit", "-qm", "Both");
	const base = git(source, "rev-parse", "HEAD");
	git(agent, "pull", "-q");
	write(agent, "SRC/a.ts", "b\n");
	git(agent, "commit", "-qam", "Work");
	bundle("HEAD", `^${base}`);
	leave();
	expect(await project.validate({ request: { base } })).toMatchObject({
		status: "accepted",
	});
});

it("does not blame a run for a machine that cannot go on", async () => {
	const { propose, validate } = setup();
	propose((root) => write(root, "src/a.ts", "b\n"));
	const bin = temporary();
	const real = execFileSync("sh", ["-c", "command -v git"]).toString().trim();
	writeFileSync(
		join(bin, "git"),
		`#!/bin/sh\ncase "$*" in *list-heads*) echo "fatal: No space left on device" >&2; exit 128;; esac\nexec ${real} "$@"\n`,
		{ mode: 0o755 },
	);
	vi.stubEnv("PATH", `${bin}:${process.env.PATH}`);
	await expect(validate()).rejects.toThrow("No space left");
	vi.unstubAllEnvs();
});

it("says what a person has to approve", async () => {
	const { propose, validate } = setup();
	propose((root) => write(root, "package.json", "{}\n"));
	expect(await validate()).toMatchObject({
		status: "accepted",
		approval: {
			approvalRequired: true,
			reasons: [{ path: "package.json", category: "dependency" }],
		},
	});
});

it("passes on that the work has to wait or did not succeed", async () => {
	const { leave, validate, output } = setup();
	const settlement = { runId: "run-1", outcome: "succeeded", usage };
	leave({
		...report,
		hasChange: false,
		answer: { status: "blocked", by: [3], reason: "Needs the schema" },
	});
	expect(await validate()).toEqual({
		status: "blocked",
		settlement,
		by: [3],
		reason: "Needs the schema",
	});
	leave({
		...report,
		outcome: "rejected",
		reason: "It ran out of time",
		usage: "unknown",
		answer: undefined,
		hasChange: false,
	});
	expect(await validate()).toEqual({
		status: "rejected",
		settlement: { ...settlement, outcome: "rejected", usage: "unknown" },
		reason: "It ran out of time",
	});
	leave({
		...report,
		outcome: "infrastructure-failure",
		reason: "An outage",
		answer: undefined,
		hasChange: false,
	});
	expect(await validate()).toMatchObject({
		status: "infrastructure-failure",
		reason: "An outage",
	});
	// The job ended before it could write anything.
	rmSync(join(output, "report.json"));
	expect(await validate()).toEqual({
		status: "infrastructure-failure",
		settlement: {
			runId: "run-1",
			outcome: "infrastructure-failure",
			usage: "unknown",
		},
		reason: "The run left no report",
	});
});

it("accepts findings of a review, but no change", async () => {
	const { propose, leave, validate, output } = setup();
	const review = {
		status: "reviewed",
		summary: "Read it.",
		findings: [
			{
				severity: "critical",
				path: "src/a.ts",
				problem: "x",
				evidence: "y",
				expected: "z",
			},
		],
	};
	const request = { task: "review", canEdit: false } as const;
	leave({ ...report, hasChange: false, answer: review });
	expect(await validate({ request })).toEqual({
		...review,
		settlement: { runId: "run-1", outcome: "succeeded", usage },
	});
	expect(await validate()).toMatchObject({
		status: "rejected",
		reason: "The answer belongs to another task",
	});
	propose((root) => write(root, "src/a.ts", "b\n"));
	leave({ ...report, answer: review });
	expect(
		await validate({ request: { task: "review", canEdit: true } }),
	).toMatchObject({ status: "rejected", reason: "The review left a change" });
	leave({ ...report, hasChange: false });
	rmSync(join(output, "change.bundle"));
	expect(await validate({ request })).toMatchObject({ status: "rejected" });
});

it("accepts decisions about a dispute, and no change with them", async () => {
	const { propose, leave, validate } = setup();
	const request = { task: "adjudicate", canEdit: false } as const;
	const decisions = [
		{ finding: 1, decision: "dismissed", reason: "The ticket asks for it." },
	];
	const settled = { status: "adjudicated", summary: "x", decisions };
	leave({ ...report, hasChange: false, answer: settled });
	expect(await validate({ request })).toMatchObject(settled);
	expect(
		await validate({ request: { task: "review", canEdit: false } }),
	).toMatchObject({
		status: "rejected",
		reason: "The answer belongs to another task",
	});
	propose((root) => write(root, "src/a.ts", "b\n"));
	leave({ ...report, answer: settled });
	expect(await validate({ request })).toMatchObject({ status: "rejected" });
	expect(
		await validate({ request: { ...request, canEdit: true } }),
	).toMatchObject({ status: "rejected", reason: "The decision left a change" });
});

it("runs nothing that a change brings along", async () => {
	const { source, propose, validate } = setup();
	const proof = join(temporary(), "ran");
	propose((root) => {
		write(root, ".gitattributes", "* diff=x filter=x\n");
		write(root, "src/a.ts", "b\n");
	});
	// Even settings of the trusted checkout cannot start a program.
	git(source, "config", "diff.x.textconv", `touch ${proof};`);
	git(source, "config", "diff.external", `touch ${proof};`);
	git(source, "config", "filter.x.smudge", `touch ${proof};`);
	expect((await validate()).status).toBe("accepted");
	expect(existsSync(proof)).toBe(false);
});

it("accepts what an author answers to its reviewers", async () => {
	const { propose, leave, validate } = setup();
	const request = { task: "rework" } as const;
	const disputes = [{ finding: 1, reason: "The ticket asks for it." }];
	const standing = { status: "disputed", disputes };
	leave({ ...report, hasChange: false, answer: standing });
	expect(await validate({ request })).toMatchObject(standing);
	expect(await validate()).toMatchObject({
		status: "rejected",
		reason: "The answer belongs to another task",
	});
	propose((root) => write(root, "src/a.ts", "b\n"));
	leave({ ...report, answer: standing });
	expect(await validate({ request })).toMatchObject({
		status: "rejected",
		reason: "The run disputes all findings but left a change",
	});
	leave({ ...report, answer: { ...answer, disputes } });
	expect(await validate({ request })).toMatchObject({
		status: "accepted",
		disputes,
	});
});

describe("a change that is merged with the default branch", () => {
	/** Both sides change a file, and only one of them removes another. */
	function diverged() {
		const world = setup();
		const { source } = world;
		const side = (name: string, edit: () => void) => {
			git(source, "checkout", "-q", "-b", name, world.base);
			edit();
			git(source, "add", "-A");
			git(source, "commit", "-qm", name);
			return git(source, "rev-parse", "HEAD");
		};
		const base = side("ticket", () => write(source, "src/a.ts", "ours\n"));
		const change = (more: () => void) =>
			side("later", () => {
				write(source, "theirs.md", "theirs\n");
				write(source, ".github/workflows/ci.yml", "on: [push]\n");
				more();
			});
		/** Runs an agent that makes this of what it finds. */
		const resolve = async (
			merge: string,
			edit: (root: string) => void,
			{ start = base, kept = [] as string[] } = {},
		) => {
			const request: ExecutionRequest = {
				...world.request,
				task: "rework",
				base: start,
				against: merge,
				merge,
			};
			const output = temporary();
			const { hasChange } = await execute({
				provider: {
					id: "fake",
					run: async (_, { directory }) => {
						edit(directory);
						return {
							status: "completed",
							output: { ...answer, disputes: [], kept },
							usage,
						};
					},
				},
				request,
				source,
				output,
				environment: { PATH: process.env.PATH },
				forbiddenSecrets: [],
			});
			expect(hasChange).toBe(true);
			const config = projectConfigSchema.parse({});
			return validateRun({ output, source, request, config });
		};
		return { ...world, base, change, resolve, side };
	}

	it("starts from the conflicts and publishes only what differs from there", async () => {
		const { source, base, change, resolve } = diverged();
		const merge = change(() => write(source, "src/a.ts", "theirs\n"));
		const verdict = await resolve(merge, (root) => {
			const found = readFileSync(join(root, "src/a.ts"), "utf8");
			expect(found).toBe(
				`<<<<<<< ${base}\nours\n=======\ntheirs\n>>>>>>> ${merge}\n`,
			);
			expect(readFileSync(join(root, "theirs.md"), "utf8")).toBe("theirs\n");
			expect(git(root, "log", "-1", "--format=%B")).toContain(
				"Merge conflict in src/a.ts",
			);
			expect(git(root, "show", `${base}:src/a.ts`)).toBe("ours");
			expect(git(root, "show", `${merge}:src/a.ts`)).toBe("theirs");
			write(root, "src/a.ts", "both\n");
		});
		expect(verdict).toMatchObject({
			status: "accepted",
			// What either side had already is not the agent's work.
			size: { files: 1, lines: 2 },
			conflicts: ["src/a.ts"],
			change: {
				base,
				merge,
				files: [
					{
						path: "src/a.ts",
						mode: "100644",
						content: Buffer.from("both\n"),
					},
				],
			},
		});
	});

	it("refuses a conflict that is still there", async () => {
		const { source, base, change, resolve } = diverged();
		const merge = change(() => write(source, "src/a.ts", "theirs\n"));
		for (const left of [
			undefined,
			`both\n>>>>>>> ${merge}\n`,
			`<<<<<<< ${base}\nboth\n`,
			"<<<<<<< HEAD\nours\ntheirs\n",
			"ours\n=======\ntheirs\n",
		])
			expect(
				await resolve(merge, (root) => {
					if (left !== undefined) write(root, "src/a.ts", left);
				}),
			).toMatchObject({
				status: "rejected",
				reason: "It left a conflict in src/a.ts",
			});
	});

	it("wants a word about each conflict that Git cannot mark", async () => {
		const { source, change, resolve } = diverged();
		const merge = change(() => rmSync(join(source, "src/a.ts")));
		expect(await resolve(merge, () => {})).toMatchObject({
			status: "rejected",
			reason:
				"It did not say what becomes of src/a.ts, which both sides changed",
		});
		expect(
			await resolve(merge, () => {}, { kept: ["src/a.ts"] }),
		).toMatchObject({
			status: "accepted",
			size: { files: 0, lines: 0 },
			conflicts: ["src/a.ts"],
			change: { merge, files: [{ path: "src/a.ts" }] },
		});
		expect(
			await resolve(merge, (root) => rmSync(join(root, "src/a.ts"))),
		).toMatchObject({
			status: "rejected",
			reason: expect.stringContaining("Nothing is left of the change"),
			needsPerson: true,
		});
	});

	it("takes no file for resolved that Git put aside", async () => {
		const { source, change, resolve } = diverged();
		const merge = change(() => {
			rmSync(join(source, "src/a.ts"));
			write(source, "src/a.ts/index.ts", "theirs\n");
		});
		expect(
			await resolve(merge, () => {}, {
				kept: ["src/a.ts", "src/b.ts"],
			}),
		).toMatchObject({
			status: "rejected",
			reason: expect.stringMatching(/^It left a conflict in src\/a\.ts~/),
		});
	});

	it("does not let a file of the project hide a conflict", async () => {
		const { source, base, change, resolve, side } = diverged();
		const merge = change(() => write(source, "src/a.ts", "theirs\n"));
		for (const rule of ["-merge", "merge=union", "conflict-marker-size=3"]) {
			const own = side(`own-${rule.replace(/\W/g, "")}`, () => {
				write(source, "src/a.ts", "ours\n");
				write(source, ".gitattributes", `*.ts ${rule}\n`);
			});
			expect(own).not.toBe(base);
			// The checkout is at the ticket's commit, as it is in a job.
			expect(await resolve(merge, () => {}, { start: own })).toMatchObject({
				status: "rejected",
				reason: "It left a conflict in src/a.ts",
			});
		}
	});

	it("finds what is left of a conflict under a heading that both sides have", async () => {
		const { source, resolve, side } = diverged();
		const about = "Title\n=======\n";
		const path = "docs/how to commit code.md";
		const start = side("base", () => write(source, path, `${about}old\n`));
		const from = (name: string, content: string) => {
			git(source, "checkout", "-q", "-b", name, start);
			write(source, path, `${about}${content}\n`);
			git(source, "commit", "-qam", name);
			return git(source, "rev-parse", "HEAD");
		};
		const merge = from("one", "theirs");
		const own = from("two", "ours");
		const settle = (content: string) =>
			resolve(merge, (root) => write(root, path, `${about}${content}`), {
				start: own,
			});
		expect(await settle("ours\n=======\ntheirs\n")).toMatchObject({
			status: "rejected",
			reason: `It left a conflict in ${path}`,
		});
		expect(await settle("ours\ntheirs\n")).toMatchObject({
			status: "accepted",
		});
	});

	it("lets one side write a heading in another way", async () => {
		const { source, resolve, side } = diverged();
		const [underlined, short] = ["Title\n=======\n", "# Title\n"];
		const start = side("base", () =>
			write(source, "a.md", `${underlined}old\n`),
		);
		const from = (name: string, content: string) => {
			git(source, "checkout", "-q", "-b", name, start);
			write(source, "a.md", content);
			git(source, "commit", "-qam", name);
			return git(source, "rev-parse", "HEAD");
		};
		const one = from("one", `${underlined}theirs\n`);
		const two = from("two", `${short}ours\n`);
		for (const [own, merge] of [
			[one, two],
			[two, one],
		] as const)
			expect(
				await resolve(
					merge,
					(root) => write(root, "a.md", `${underlined}theirs and ours\n`),
					{ start: own },
				),
			).toMatchObject({ status: "accepted" });
	});

	it("finds marks that were moved to another file", async () => {
		const { source, change, resolve } = diverged();
		const merge = change(() => write(source, "src/a.ts", "theirs\n"));
		expect(
			await resolve(merge, (root) =>
				renameSync(join(root, "src/a.ts"), join(root, "src/z.ts")),
			),
		).toMatchObject({
			status: "rejected",
			reason: "It left a conflict in src/z.ts",
		});
	});

	it("counts what an agent undoes beside the conflict", async () => {
		const { source, change, resolve } = diverged();
		const merge = change(() => {
			write(source, "src/a.ts", "theirs\n");
			write(source, "src/large.ts", "line\n".repeat(5_000));
		});
		expect(
			await resolve(merge, (root) => {
				write(root, "src/a.ts", "both\n");
				rmSync(join(root, "src/large.ts"));
			}),
		).toMatchObject({
			status: "rejected",
			reason: expect.stringContaining("It changes 5002 lines"),
		});
	});

	it("leaves a submodule in conflict to a person", async () => {
		const { source, change, resolve, side } = diverged();
		const point = (id: string) =>
			git(source, "update-index", "--add", "--cacheinfo", `160000,${id},lib`);
		const pointing = (name: string, id: string, from: string) => {
			git(source, "checkout", "-q", "-b", name, from);
			point(id);
			git(source, "commit", "-qm", name);
			return git(source, "rev-parse", "HEAD");
		};
		const first = pointing("lib", "1".repeat(40), "main");
		const own = pointing("lib-own", "2".repeat(40), first);
		const merge = pointing("lib-theirs", "3".repeat(40), first);
		git(source, "checkout", "-q", "main");
		void [change, side];
		expect(
			await resolve(merge, (root) => write(root, "x.md", "x\n"), {
				start: own,
			}),
		).toMatchObject({
			status: "rejected",
			reason: expect.stringContaining("lib is another repository"),
			needsPerson: true,
		});
	});

	it("leaves marks alone that belong to a document", async () => {
		const { source, change, resolve, side } = diverged();
		const about = "Title\n=======\n";
		const merge = change(() => write(source, "src/a.ts", `${about}theirs\n`));
		const own = side("titled", () =>
			write(source, "src/a.ts", `${about}ours\n`),
		);
		expect(
			await resolve(
				merge,
				// Both sides added a heading, and the agent keeps both.
				(root) => write(root, "src/a.ts", `${about}theirs\n${about}ours\n`),
				{ start: own },
			),
		).toMatchObject({ status: "accepted" });
	});

	it("takes no other change for the merge", async () => {
		const { source, change, propose, validate } = diverged();
		const merge = change(() => write(source, "src/a.ts", "theirs\n"));
		propose((root) => write(root, "src/a.ts", "both\n"));
		expect(
			await validate({ request: { task: "implement", merge } }),
		).toMatchObject({
			status: "rejected",
			reason: "The change cannot be read",
		});
	});

	it("leaves workflow files to a person, whoever changed them", async () => {
		const { source, change, resolve, side } = diverged();
		const merge = change(() => write(source, "src/a.ts", "theirs\n"));
		const own = side("person", () => {
			write(source, "src/a.ts", "ours\n");
			write(source, ".github/workflows/other.yml", "on: push\n");
		});
		expect(
			await resolve(merge, (root) => write(root, "src/a.ts", "both\n"), {
				start: own,
			}),
		).toMatchObject({
			status: "rejected",
			reason: expect.stringMatching(
				/^A person has to resolve this conflict.*only a person can change$/,
			),
		});
	});
});
