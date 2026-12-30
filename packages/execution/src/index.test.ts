import { execFileSync } from "node:child_process";
import {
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
import { afterEach, expect, it } from "vitest";
import {
	type ExecutionProvider,
	execute,
	fakeProvider,
	type RunRequest,
	runReportSchema,
} from "./index.js";

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0))
		rmSync(root, { recursive: true, force: true });
});
function temporary() {
	const root = mkdtempSync(join(tmpdir(), "factory-execution-test-"));
	roots.push(root);
	return root;
}
const git = (cwd: string, ...args: string[]) =>
	execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
function write(root: string, path: string, content: string) {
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
const done = {
	status: "completed",
	title: "Fix rounding",
	description: "Rounds once.",
};

function setup() {
	const source = temporary();
	git(source, "init", "-q", "-b", "main");
	write(source, "src/a.ts", "a");
	write(source, "old.txt", "old");
	write(source, ".gitignore", "node_modules/\n");
	git(source, "add", "-A");
	git(
		source,
		"-c",
		"user.name=Owner",
		"-c",
		"user.email=owner@example.com",
		"commit",
		"-qm",
		"Start",
	);
	const base = git(source, "rev-parse", "HEAD");
	const output = temporary();
	const request: RunRequest = {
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
	const run = (
		provider: ExecutionProvider,
		over: { request?: object; environment?: Record<string, string> } = {},
	) =>
		execute({
			provider,
			source,
			output,
			environment: over.environment ?? { PATH: process.env.PATH ?? "" },
			forbiddenSecrets: ["FACTORY_ENGINEERING_KEY"],
			request: { ...request, ...over.request },
		});
	const changed = (base: string) => {
		const inspect = temporary();
		git(inspect, "init", "-q");
		git(inspect, "fetch", "-q", source, base);
		git(inspect, "fetch", "-q", join(output, "change.bundle"), "HEAD");
		expect(git(inspect, "rev-list", "--count", `${base}..FETCH_HEAD`)).toBe(
			"1",
		);
		return git(inspect, "diff", "--name-status", base, "FETCH_HEAD").split(
			"\n",
		);
	};
	return { source, output, base, run, changed };
}

it("hands over one commit on top of the base, and a report", async () => {
	const { output, base, run, changed } = setup();
	const report = await run(
		fakeProvider([
			{
				edit: {
					"src/a.ts": "b",
					"new/file.ts": "n",
					"old.txt": null,
					"node_modules/x.js": "ignored",
				},
				output: done,
				usage,
			},
		]),
	);
	expect(report).toEqual({
		version: 1,
		runId: "run-1",
		outcome: "succeeded",
		usage,
		result: done,
		hasChange: true,
	});
	expect(changed(base)).toEqual([
		"A\tnew/file.ts",
		"D\told.txt",
		"M\tsrc/a.ts",
	]);
	const saved = JSON.parse(readFileSync(join(output, "report.json"), "utf8"));
	expect(runReportSchema.parse(saved)).toEqual(report);
});

it("leaves the source as it was and nothing else behind", async () => {
	const { source, run } = setup();
	const places: string[] = [];
	const inner = fakeProvider([
		{ edit: { "src/a.ts": "b" }, output: done, usage },
	]);
	await run({
		id: "spy",
		run: async (request, workspace) => {
			places.push(workspace.directory, workspace.environment.HOME ?? "");
			return inner.run(request, workspace);
		},
	});
	expect(git(source, "status", "--porcelain")).toBe("");
	expect(places).toHaveLength(2);
	for (const place of places) {
		expect(place.startsWith(source)).toBe(false);
		expect(existsSync(place)).toBe(false);
	}
});

it("gives an agent no way to write to GitHub", async () => {
	const { source, run } = setup();
	git(source, "remote", "add", "origin", "https://github.com/acme/shop");
	let seen: Record<string, string> = {};
	let remotes = "?";
	await run(
		{
			id: "spy",
			secrets: ["CLAUDE_KEY"],
			run: async (_request, { directory, environment }) => {
				seen = environment;
				remotes = git(directory, "remote", "-v");
				return { status: "completed", output: done, usage };
			},
		},
		{
			environment: {
				PATH: process.env.PATH ?? "",
				CLAUDE_KEY: "provider",
				RUNNER_TOKEN: "x",
				GITHUB_REPOSITORY: "acme/shop",
			},
		},
	);
	expect(remotes).toBe("");
	expect(Object.keys(seen).sort()).toEqual([
		"CLAUDE_KEY",
		"GIT_CONFIG_GLOBAL",
		"GIT_CONFIG_NOSYSTEM",
		"GIT_TERMINAL_PROMPT",
		"HOME",
		"LANG",
		"PATH",
		"TMPDIR",
	]);
});

it.each([
	"GITHUB_TOKEN",
	"GH_TOKEN",
	"ACTIONS_ID_TOKEN_REQUEST_TOKEN",
	"ACTIONS_RUNTIME_TOKEN",
	"FACTORY_ENGINEERING_KEY",
])("refuses to start beside %s", async (name) => {
	const { run } = setup();
	await expect(
		run(fakeProvider([]), { environment: { PATH: "", [name]: "secret" } }),
	).rejects.toThrow(`${name} must not be where agents run`);
});

it("refuses a checkout that still holds credentials", async () => {
	const { source, run } = setup();
	git(
		source,
		"config",
		"http.https://github.com/.extraheader",
		"AUTHORIZATION: basic x",
	);
	await expect(run(fakeProvider([]))).rejects.toThrow("holds credentials");
});

it("ignores changes by an agent that may only read", async () => {
	const { output, run } = setup();
	const report = await run(
		fakeProvider([{ edit: { "src/a.ts": "b" }, output: done, usage }]),
		{ request: { canEdit: false } },
	);
	expect(report.hasChange).toBe(false);
	expect(readdirSync(output)).toEqual(["report.json"]);
});

it("is not misled by what an agent does to its own Git data", async () => {
	const { base, run, changed } = setup();
	await run({
		id: "rewriter",
		run: async (_request, { directory }) => {
			write(directory, "src/a.ts", "b");
			git(directory, "add", "-A");
			git(
				directory,
				"-c",
				"user.name=x",
				"-c",
				"user.email=x",
				"commit",
				"-qm",
				"x",
			);
			git(directory, "checkout", "-q", "--orphan", "other");
			write(directory, ".git/hooks/pre-commit", "#!/bin/sh\nexit 1");
			git(directory, "config", "core.worktree", "/");
			return { status: "completed", output: done, usage };
		},
	});
	expect(changed(base)).toEqual(["M\tsrc/a.ts"]);
});

it.each([
	["an outage", { fail: "outage" }, "infrastructure-failure", "outage"],
	["a rate limit", { fail: "rate-limited" }, "infrastructure-failure", "rate"],
	["a crash", { fail: "crash" }, "infrastructure-failure", "crashed"],
	[
		"output of another shape",
		{ output: { ok: 1 }, usage },
		"rejected",
		"output",
	],
	["no output", { output: undefined, usage }, "rejected", "output"],
	[
		"more use than it was given",
		{ output: done, usage: { ...usage, tokens: 101 } },
		"rejected",
		"tokens",
	],
] as const)("reports %s", async (_case, step, outcome, reason) => {
	const { output, run } = setup();
	const report = await run(fakeProvider([step]));
	expect(report).toMatchObject({ outcome, hasChange: false });
	expect(report.reason).toContain(reason);
	expect(report.result).toBeUndefined();
	expect(readdirSync(output)).toEqual(["report.json"]);
	if ("fail" in step) expect(report.usage).toBe("unknown");
});

it("stops a run that takes too long, also one that ignores the signal", async () => {
	const { run } = setup();
	const limits = { runtimeSeconds: 1 };
	const stuck: ExecutionProvider = {
		id: "stuck",
		run: () => new Promise(() => {}),
	};
	for (const provider of [fakeProvider([{ fail: "hang" }]), stuck])
		expect(await run(provider, { request: { limits } })).toMatchObject({
			outcome: "rejected",
			reason: "It did not finish within 1 seconds",
			usage: "unknown",
		});
});

it("repeats the same failures in the same order", async () => {
	const { run } = setup();
	const provider = fakeProvider([
		{ fail: "outage" },
		{ output: { ok: 1 }, usage },
		{ edit: { "src/a.ts": "b" }, output: done, usage },
	]);
	const outcomes = [];
	for (let i = 0; i < 3; i++) outcomes.push((await run(provider)).outcome);
	expect(outcomes).toEqual(["infrastructure-failure", "rejected", "succeeded"]);
	// A provider that throws still leaves a report behind.
	expect(await run(provider)).toMatchObject({
		outcome: "infrastructure-failure",
		reason: "The run crashed",
		usage: "unknown",
	});
});

it("reports success without a change when nothing changed", async () => {
	const { run } = setup();
	const blocked = { status: "blocked", by: [12], reason: "Needs the schema" };
	expect(await run(fakeProvider([{ output: blocked, usage }]))).toMatchObject({
		outcome: "succeeded",
		hasChange: false,
		result: blocked,
	});
	expect(await run(fakeProvider([{ output: done, usage }]))).toMatchObject({
		outcome: "rejected",
		reason: expect.stringContaining("changed nothing"),
	});
});

it("refuses a request it does not understand before running anything", async () => {
	const { run } = setup();
	const provider = fakeProvider([]);
	for (const request of [{ version: 2 }, { base: "main" }, { extra: 1 }])
		await expect(run(provider, { request })).rejects.toThrow(
			"Invalid run request",
		);
	await expect(
		run(provider, { request: { base: "f".repeat(40) } }),
	).rejects.toThrow("Cannot prepare");
});
