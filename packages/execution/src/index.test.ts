import { execFileSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	truncateSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, expect, it, vi } from "vitest";
import {
	type ExecutionProvider,
	type ExecutionRequest,
	execute,
	executionReportSchema,
	fakeProvider,
} from "./index.js";

// Each test starts many Git processes, which take longer on a busy machine.
vi.setConfig({ testTimeout: 30_000 });

const roots: string[] = [];
afterAll(() => {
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
	const run = (
		provider: ExecutionProvider,
		over: {
			request?: object;
			environment?: Record<string, string>;
			output?: string;
		} = {},
	) =>
		execute({
			provider,
			source,
			output: over.output ?? output,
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

it.concurrent("hands over one commit on top of the base, and a report", async () => {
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
		answer: done,
		hasChange: true,
	});
	expect(changed(base)).toEqual([
		"A\tnew/file.ts",
		"D\told.txt",
		"M\tsrc/a.ts",
	]);
	const saved = JSON.parse(readFileSync(join(output, "report.json"), "utf8"));
	expect(executionReportSchema.parse(saved)).toEqual(report);
});

it.concurrent("leaves the source as it was and nothing else behind", async () => {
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

it.concurrent("gives an agent no way to write to GitHub", async () => {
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

it.concurrent.each([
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

it.concurrent("refuses a checkout that still holds credentials", async () => {
	const header = "http.https://github.com/.extraheader";
	for (const arrange of [
		(source: string) => git(source, "config", header, "AUTHORIZATION: basic x"),
		(source: string) =>
			git(source, "remote", "add", "o", "https://x:token@github.com/a/b"),
		// Newer checkouts keep the token in a file of its own.
		(source: string) => {
			const file = join(temporary(), "credentials");
			git(source, "config", "--file", file, header, "AUTHORIZATION: basic x");
			git(source, "config", "includeIf.gitdir:/elsewhere/.path", file);
		},
	]) {
		const { source, run } = setup();
		arrange(source);
		await expect(run(fakeProvider([]))).rejects.toThrow("holds credentials");
	}
});

it.concurrent("ignores changes by an agent that may only read", async () => {
	const { output, run } = setup();
	const report = await run(
		fakeProvider([{ edit: { "src/a.ts": "b" }, output: done, usage }]),
		{ request: { canEdit: false } },
	);
	expect(report.hasChange).toBe(false);
	expect(readdirSync(output)).toEqual(["report.json"]);
});

it.concurrent("is not misled by what an agent does to its own Git data", async () => {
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

it.concurrent.each([
	["an outage", { fail: "outage" }, "infrastructure-failure", "outage"],
	["a rate limit", { fail: "rate-limited" }, "infrastructure-failure", "rate"],
	[
		"a refused credential",
		{ fail: "misconfigured" },
		"infrastructure-failure",
		"credential",
	],
	["a crash", { fail: "crash" }, "infrastructure-failure", "crashed"],
	[
		"a missing credential",
		{ fail: "no-credential" },
		"infrastructure-failure",
		"`credentials.providerSecret`",
	],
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
	expect(report.answer).toBeUndefined();
	expect(readdirSync(output)).toEqual(["report.json"]);
	if ("fail" in step) expect(report.usage).toBe("unknown");
});

it.concurrent("stops a run that takes too long, also one that ignores the signal", async () => {
	const { run } = setup();
	const limits = { runtimeSeconds: 1 };
	const stuck: ExecutionProvider = {
		id: "stuck",
		run: () => new Promise(() => {}),
	};
	for (const provider of [fakeProvider([{ fail: "hang" }]), stuck])
		expect(
			await run(provider, { request: { limits }, output: temporary() }),
		).toMatchObject({
			outcome: "rejected",
			reason: "It did not finish within 1 seconds",
			usage: "unknown",
		});
});

it.concurrent("repeats the same failures in the same order", async () => {
	const { run } = setup();
	const provider = fakeProvider([
		{ fail: "outage" },
		{ output: { ok: 1 }, usage },
		{ edit: { "src/a.ts": "b" }, output: done, usage },
	]);
	const outcomes = [];
	for (let i = 0; i < 3; i++)
		outcomes.push((await run(provider, { output: temporary() })).outcome);
	expect(outcomes).toEqual(["infrastructure-failure", "rejected", "succeeded"]);
	// A provider that throws still leaves a report behind.
	expect(await run(provider, { output: temporary() })).toMatchObject({
		outcome: "infrastructure-failure",
		reason: "The run crashed: The fake provider has no step left",
		usage: "unknown",
	});
});

it.concurrent("reports success without a change when nothing changed", async () => {
	const { run } = setup();
	const blocked = { status: "blocked", by: [12], reason: "Needs the schema" };
	expect(await run(fakeProvider([{ output: blocked, usage }]))).toMatchObject({
		outcome: "succeeded",
		hasChange: false,
		answer: blocked,
	});
	expect(
		await run(fakeProvider([{ output: done, usage }]), { output: temporary() }),
	).toMatchObject({
		outcome: "rejected",
		reason: expect.stringContaining("changed nothing"),
	});
});

it.concurrent("refuses a request it does not understand before running anything", async () => {
	const { run } = setup();
	const provider = fakeProvider([]);
	for (const request of [{ version: 2 }, { base: "main" }, { extra: 1 }])
		await expect(run(provider, { request })).rejects.toThrow(
			"Invalid execution request",
		);
	await expect(
		run(provider, { request: { base: "f".repeat(40) } }),
	).rejects.toThrow("Cannot prepare");
});

/** A provider that does something to its copy and says it is done. */
const acting = (
	act: (directory: string) => unknown,
	over: object = {},
): ExecutionProvider => ({
	id: "acting",
	run: async (_request, { directory }) => {
		await act(directory);
		return { status: "completed", output: done, usage, ...over };
	},
});
const identity = ["-c", "user.name=x", "-c", "user.email=x"];

it.concurrent("rejects work it cannot hand over whole", async () => {
	for (const [act, reason] of [
		[
			(directory: string) => {
				write(directory, "pkg/a.ts", "a");
				git(join(directory, "pkg"), "init", "-q");
			},
			"another Git repository at pkg",
		],
		[
			(directory: string) => {
				write(directory, "pkg/a.ts", "a");
				git(join(directory, "pkg"), "init", "-q");
				git(join(directory, "pkg"), "add", "-A");
				git(join(directory, "pkg"), ...identity, "commit", "-qm", "x");
			},
			"another Git repository at pkg",
		],
		[
			(directory: string) => {
				write(directory, "big.bin", "");
				truncateSync(join(directory, "big.bin"), 3_000_000_000);
			},
			"more than 50 MB",
		],
	] as const) {
		const { output, run } = setup();
		expect(await run(acting(act))).toMatchObject({
			outcome: "rejected",
			usage,
			reason: expect.stringContaining(reason),
			hasChange: false,
		});
		expect(readdirSync(output)).toEqual(["report.json"]);
	}
});

it.concurrent("rejects work inside a submodule, which would get lost", async () => {
	const { source, base, run } = setup();
	git(source, "update-index", "--add", "--cacheinfo", `160000,${base},sub`);
	git(source, ...identity, "commit", "-qm", "Submodule");
	const request = { base: git(source, "rev-parse", "HEAD") };
	expect(
		await run(
			acting((directory) => write(directory, "sub/a.ts", "a")),
			{
				request,
			},
		),
	).toMatchObject({
		outcome: "rejected",
		reason: expect.stringContaining("inside the submodule sub"),
	});
	expect(
		await run(
			acting((directory) => write(directory, "b.ts", "b")),
			{
				request,
				output: temporary(),
			},
		),
	).toMatchObject({ outcome: "succeeded" });
});

it.concurrent("gives an agent no path to the Git data that is used to read its work", async () => {
	const { base, run, changed } = setup();
	await run(
		acting((directory) => {
			write(directory, "hidden.ts", "h");
			for (const folder of readdirSync(join(directory, "..")))
				for (const place of [folder, `${folder}/.git`]) {
					const git = join(directory, "..", place);
					if (existsSync(join(git, "objects")))
						write(git, "info/exclude", "hidden.ts");
				}
		}),
	);
	expect(changed(base)).toEqual(["A\thidden.ts"]);
});

it.concurrent("does not take Git's own conversions for a change", async () => {
	const { source, run } = setup();
	write(source, "windows.txt", "a\r\nb\r\n");
	git(source, "add", "-A");
	write(source, ".gitattributes", "*.txt text\n");
	git(source, "add", ".gitattributes");
	git(source, ...identity, "commit", "-qm", "CRLF");
	const request = { base: git(source, "rev-parse", "HEAD") };
	expect(
		await run(
			acting(() => {}),
			{ request },
		),
	).toMatchObject({
		reason: expect.stringContaining("changed nothing"),
	});
});

it.concurrent("counts a run that stops itself when time is up as out of time", async () => {
	const { run } = setup();
	const obedient: ExecutionProvider = {
		id: "obedient",
		run: (_request, { signal }) =>
			new Promise((_resolve, reject) =>
				signal.addEventListener("abort", () => reject(Error("aborted"))),
			),
	};
	expect(
		await run(obedient, { request: { limits: { runtimeSeconds: 1 } } }),
	).toMatchObject({ outcome: "rejected" });
});

it.concurrent("treats impossible use as unknown and still reports", async () => {
	const { run } = setup();
	const provider = acting((directory) => write(directory, "b.ts", "b"), {
		usage: { ...usage, tokens: 1.5 },
	});
	expect(await run(provider)).toMatchObject({
		outcome: "succeeded",
		usage: "unknown",
	});
});

it.concurrent("says why a run crashed without repeating a credential", async () => {
	const { run } = setup();
	const report = await run(
		{
			id: "leaky",
			secrets: ["CLAUDE_KEY"],
			run: async () => {
				throw Error("Bad key swordfish-1234 for the API");
			},
		},
		{
			environment: {
				PATH: process.env.PATH ?? "",
				CLAUDE_KEY: "swordfish-1234",
			},
		},
	);
	expect(report.reason).toContain("Bad key");
	expect(report.reason).not.toContain("swordfish");
});

it.concurrent("needs an empty output folder of its own", async () => {
	const { output, run } = setup();
	write(output, "change.bundle", "older");
	await expect(run(fakeProvider([]))).rejects.toThrow("must be empty");
});

it.concurrent("deletes the copy even when an agent made it hard to delete", async () => {
	const { run } = setup();
	let copy = "";
	await run(
		acting((directory) => {
			copy = directory;
			write(directory, "cache/deep/file", "x");
			chmodSync(join(directory, "cache/deep"), 0o500);
		}),
	);
	expect(existsSync(copy)).toBe(false);
});

it.concurrent("does not count time spent waiting for an outage as an attempt", async () => {
	const { run } = setup();
	const waiting: ExecutionProvider = {
		id: "waiting",
		run: (_request, { signal }) =>
			new Promise((resolve) =>
				signal.addEventListener("abort", () =>
					resolve({ status: "failed", kind: "outage", usage: "unknown" }),
				),
			),
	};
	expect(
		await run(waiting, { request: { limits: { runtimeSeconds: 1 } } }),
	).toMatchObject({ outcome: "infrastructure-failure" });
});

it.concurrent("takes credentials out of an answer and passes on a known problem", async () => {
	const { run } = setup();
	const environment = {
		PATH: process.env.PATH ?? "",
		CLAUDE_KEY: "swordfish-1234",
	};
	const secrets = ["CLAUDE_KEY"];
	const leaky = acting((directory) => write(directory, "b.ts", "b"), {
		output: { ...done, description: "Uses swordfish-1234" },
	});
	const report = await run({ ...leaky, secrets }, { environment });
	expect(report.outcome).toBe("succeeded");
	expect(JSON.stringify(report)).not.toContain("swordfish");
	expect(
		await run(
			acting(() => {}, {
				output: undefined,
				problem: "The answer was cut off",
			}),
			{ output: temporary() },
		),
	).toMatchObject({ outcome: "rejected", reason: "The answer was cut off" });
});

it.concurrent("hands over a file that took the place of a folder", async () => {
	const { run, changed, base } = setup();
	const report = await run(
		acting((directory) => {
			rmSync(join(directory, "src"), { recursive: true });
			write(directory, "src", "one file");
		}),
	);
	expect(report.outcome).toBe("succeeded");
	expect(changed(base)).toContain("A\tsrc");
});

it.concurrent("lets a reviewer compare a change, but not make one", async () => {
	const { run, source, base, output } = setup();
	write(source, "src/a.ts", "b");
	git(source, "add", "-A");
	git(source, "-c", "user.name=x", "-c", "user.email=x", "commit", "-qm", "b");
	const head = git(source, "rev-parse", "HEAD");
	let seen = "";
	const finding = {
		severity: "major",
		path: "src/a.ts",
		line: 1,
		problem: "It is b.",
		evidence: "The file says b.",
		expected: "It says a.",
	};
	const answer = {
		status: "reviewed",
		summary: "Read it.",
		findings: [finding],
	};
	const report = await run(
		acting(
			(directory) => {
				seen = git(directory, "diff", base, "HEAD", "--", "src/a.ts");
				write(directory, "src/a.ts", "c");
			},
			{ output: answer },
		),
		{
			request: { task: "review", base: head, against: base, canEdit: false },
		},
	);
	expect(seen).toContain("-a\n");
	expect(seen).toContain("+b\n");
	expect(report).toMatchObject({
		outcome: "succeeded",
		answer,
		hasChange: false,
	});
	expect(existsSync(join(output, "change.bundle"))).toBe(false);
	const { evidence: _, ...unproven } = finding;
	expect(
		await run(
			acting(() => {}, { output: { ...answer, findings: [unproven] } }),
			{
				output: temporary(),
				request: { task: "review", base: head, against: base, canEdit: false },
			},
		),
	).toMatchObject({ outcome: "rejected" });
});
