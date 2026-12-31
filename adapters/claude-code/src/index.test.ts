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
import { join, resolve } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { afterEach, expect, it } from "vitest";
import { nothingUsed } from "../../../packages/budget/src/index.js";
import type { ExecutionRequest } from "../../../packages/execution/src/index.js";
import { claudeCode } from "./index.js";

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0))
		rmSync(root, { recursive: true, force: true });
});

const output = { status: "completed", title: "Fix", description: "Fixed." };
const assistant = (id: string, tokens: number, error?: string) => ({
	print: {
		type: "assistant",
		message: {
			id,
			usage: {
				input_tokens: tokens - 2,
				cache_creation_input_tokens: 1,
				cache_read_input_tokens: 0,
				output_tokens: 1,
			},
		},
		...(error && { error }),
	},
});
/** What Claude Code prints while a request to the model runs. */
const streaming = (id: string, input: number, output: number) => [
	{
		print: {
			type: "stream_event",
			parent_tool_use_id: null,
			event: {
				type: "message_start",
				message: { id, usage: { input_tokens: input, output_tokens: 1 } },
			},
		},
	},
	{
		print: {
			type: "stream_event",
			parent_tool_use_id: null,
			event: { type: "message_delta", usage: { output_tokens: output } },
		},
	},
];
const result = (over: object = {}) => ({
	print: {
		type: "result",
		subtype: "success",
		is_error: false,
		total_cost_usd: 0.25,
		usage: {
			input_tokens: 10,
			cache_creation_input_tokens: 5,
			cache_read_input_tokens: 20,
			output_tokens: 7,
		},
		structured_output: { result: output },
		...over,
	},
});

function setup(scenario: object[], over: Partial<ExecutionRequest> = {}) {
	const root = mkdtempSync(join(tmpdir(), "factory-claude-"));
	roots.push(root);
	const [home, directory, record] = ["home", "project", "record.json"].map(
		(name) => join(root, name),
	) as [string, string, string];
	mkdirSync(home);
	mkdirSync(directory);
	writeFileSync(
		join(root, "fake-claude.json"),
		JSON.stringify({ scenario, record }),
	);
	const request: ExecutionRequest = {
		version: 1,
		runId: "run-1",
		ticket: 7,
		task: "implement",
		agent: "typescript",
		base: "a".repeat(40),
		canEdit: true,
		instructions: "Be careful.",
		prompt: "Fix it. $(rm -rf /)",
		limits: { runtimeSeconds: 60 },
		...over,
	};
	const controller = new AbortController();
	const run = (key = "sk-ant-api03-key") =>
		claudeCode({
			credential: "CLAUDE_KEY",
			command: resolve("tests/support/fake-claude.mjs"),
		}).run(request, {
			directory,
			environment: {
				PATH: process.env.PATH ?? "",
				HOME: home,
				CLAUDE_KEY: key,
			},
			signal: controller.signal,
		});
	const called = () => JSON.parse(readFileSync(record, "utf8"));
	return { root, directory, run, called, controller };
}

it("runs Claude Code and returns its structured answer and use", async () => {
	const { run, called, directory } = setup([
		assistant("m1", 5),
		// One request can print several messages.
		assistant("m1", 5),
		assistant("m2", 5),
		result(),
	]);
	expect(await run()).toEqual({
		status: "completed",
		output,
		usage: {
			tokens: 42,
			requests: 2,
			aiCost: 0.25,
			infrastructureCost: 0,
			generatedTickets: 0,
		},
		estimated: true,
	});
	const { args, cwd, prompt, instructions } = called();
	expect(cwd).toBe(directory);
	expect(prompt).toBe("Fix it. $(rm -rf /)");
	expect(instructions).toBe("Be careful.");
	expect(args.join(" ")).not.toContain("Fix it");
});

it("loads nothing the project brings along and asks nobody", async () => {
	const { run, called } = setup([result()]);
	await run();
	const { args } = called();
	const after = (name: string) => args[args.indexOf(name) + 1];
	expect(args).toContain("--bare");
	expect(args).toContain("--strict-mcp-config");
	expect(args).toContain("--no-session-persistence");
	expect(after("--setting-sources")).toBe("user");
	expect(after("--permission-prompts")).toBe("none");
	expect(after("--tools")).toBe("Read,Glob,Grep,Bash,Edit,Write");
	expect(after("--allowedTools")).toBe("Read,Glob,Grep,Bash,Edit(./**)");
	// The API accepts only an object at the top.
	const schema = JSON.parse(after("--json-schema"));
	// Claude Code refuses a schema that names its own version.
	expect(schema).not.toHaveProperty("$schema");
	expect(schema).toMatchObject({
		type: "object",
		required: ["result"],
	});
	const reader = setup([result()], { canEdit: false });
	await reader.run();
	expect(reader.called().args).toContain("Read,Glob,Grep,Bash");
});

it("passes the credential to Claude Code only, by the name it expects", async () => {
	const { run, called } = setup([result()]);
	await run();
	const { environment } = called();
	expect(environment).toMatchObject({
		ANTHROPIC_API_KEY: "sk-ant-api03-key",
		CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: "1",
		CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1",
	});
	expect(environment).not.toHaveProperty("CLAUDE_KEY");
	expect(JSON.stringify(called().args)).not.toContain("sk-ant");

	const subscription = setup([result()]);
	await subscription.run("sk-ant-oat01-token");
	expect(subscription.called().environment).toMatchObject({
		CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-token",
	});
	expect(subscription.called().environment).not.toHaveProperty(
		"ANTHROPIC_API_KEY",
	);
	// Bare mode does not read this kind of credential.
	expect(subscription.called().args).toContain("--safe-mode");
	expect(subscription.called().args).not.toContain("--bare");
});

it("asks for the model and cost limit of the request", async () => {
	const { run, called } = setup([result()], {
		model: "claude-model",
		limits: { runtimeSeconds: 60, aiCost: 1.5 },
	});
	await run();
	const args = called().args.join(" ");
	expect(args).toContain("--model claude-model");
	expect(args).toContain("--max-budget-usd 1.5");
});

it("stops a run at its token or request limit", async () => {
	for (const [limits, stoppedAt] of [
		[{ tokens: 12 }, "tokens"],
		[{ requests: 2 }, "requests"],
	] as const) {
		const { run } = setup(
			[
				assistant("m1", 5),
				assistant("m2", 5),
				assistant("m3", 5),
				{ hang: true },
			],
			{ limits: { runtimeSeconds: 60, aiCost: 2, ...limits } },
		);
		expect(await run()).toMatchObject({
			status: "completed",
			stoppedAt,
			output: undefined,
			usage: { tokens: 15, requests: 3 },
		});
	}
});

it("counts what the model writes while it writes it", async () => {
	const { run } = setup(
		[
			...streaming("m1", 10, 500),
			// The finished message repeats only a first guess at its length.
			assistant("m1", 12),
			...streaming("m2", 10, 600),
			{ hang: true },
		],
		{ limits: { runtimeSeconds: 60, tokens: 1_000, aiCost: 2 } },
	);
	expect(await run()).toMatchObject({
		stoppedAt: "tokens",
		// Nobody has said what it cost, so it may have cost everything.
		usage: { tokens: 1_120, requests: 2, aiCost: 2 },
	});
	const uncapped = setup([...streaming("m1", 10, 500), { hang: true }], {
		limits: { runtimeSeconds: 60, tokens: 100 },
	});
	expect(await uncapped.run()).toMatchObject({
		stoppedAt: "tokens",
		usage: "unknown",
	});
});

it("reports the cost limit Claude Code stopped at", async () => {
	const { run } = setup(
		[
			result({
				subtype: "error_max_budget_usd",
				is_error: true,
				structured_output: undefined,
			}),
			{ exit: 1 },
		],
		{ limits: { runtimeSeconds: 60, aiCost: 0.25 } },
	);
	expect(await run()).toMatchObject({
		status: "completed",
		stoppedAt: "aiCost",
	});
});

it.each([
	["rate_limit", "rate-limited"],
	["overloaded", "outage"],
	["server_error", "outage"],
	["authentication_failed", "misconfigured"],
	["billing_error", "misconfigured"],
	["model_not_found", "misconfigured"],
])("tells what an API error (%s) means", async (error, kind) => {
	const { run } = setup([
		{ print: { type: "system", subtype: "api_retry", error, attempt: 1 } },
		result({ is_error: true, structured_output: undefined }),
		{ exit: 1 },
	]);
	expect(await run()).toMatchObject({
		status: "failed",
		kind,
		estimated: true,
	});
	const direct = setup([
		assistant("m1", 5, error),
		result({ is_error: true, structured_output: undefined }),
		{ exit: 1 },
	]);
	expect(await direct.run()).toMatchObject({ status: "failed", kind });
});

it("tells a model's own failures from those of the service", async () => {
	const failed = (error: string) => [
		assistant("m1", 5, error),
		result({ is_error: true, structured_output: undefined }),
		{ exit: 1 },
	];
	expect(await setup(failed("max_output_tokens")).run()).toMatchObject({
		status: "completed",
		output: undefined,
		problem: expect.stringContaining("longer"),
	});
	expect(await setup(failed("invalid_request")).run()).toMatchObject({
		status: "completed",
		output: undefined,
		problem: expect.stringContaining("refused the request"),
	});
	expect(
		await setup([
			result({ subtype: "error_during_execution", is_error: true }),
		]).run(),
	).toMatchObject({ status: "failed", kind: "crashed", estimated: true });
});

it("says that it was waiting for the service when time is up", async () => {
	const { run, controller, called } = setup([
		{
			print: {
				type: "system",
				subtype: "api_retry",
				error: "overloaded",
				attempt: 5,
			},
		},
		{ hang: true },
	]);
	const running = run();
	for (;;) {
		await wait(100);
		try {
			called();
			break;
		} catch {
			// It has not started yet.
		}
	}
	await wait(200);
	controller.abort();
	expect(await running).toMatchObject({ status: "failed", kind: "outage" });
});

it("does not wait for a refused credential to be accepted", async () => {
	const retry = (attempt: number) => ({
		print: {
			type: "system",
			subtype: "api_retry",
			error: "authentication_failed",
			attempt,
		},
	});
	const { run } = setup([retry(1), retry(2), { hang: true }]);
	expect(await run()).toEqual({
		status: "failed",
		kind: "misconfigured",
		detail: "authentication_failed",
		usage: nothingUsed,
	});
	// What an earlier request cost is not known.
	const later = setup([assistant("m1", 5), retry(1), retry(2), { hang: true }]);
	expect(await later.run()).toMatchObject({
		kind: "misconfigured",
		usage: "unknown",
	});
});

it("removes the empty files the sandbox leaves, and no others", async () => {
	const { run, directory } = setup([
		{ write: ".env", content: "" },
		{ write: "yarn.lock", content: "written" },
		{ write: "empty.txt", content: "" },
		result(),
	]);
	writeFileSync(join(directory, ".npmrc"), "");
	await run();
	expect(readdirSync(directory).sort()).toEqual([
		".npmrc",
		"empty.txt",
		"yarn.lock",
	]);
});

it("says what Claude Code complained about when it could not start", async () => {
	const { run } = setup([{ complain: "bubblewrap is required" }, { exit: 1 }]);
	expect(await run()).toMatchObject({
		kind: "crashed",
		detail: "bubblewrap is required",
	});
});

it("reports an answer without the agreed structure as no output", async () => {
	for (const over of [
		{ structured_output: undefined },
		{
			subtype: "error_max_structured_output_retries",
			is_error: true,
			structured_output: undefined,
		},
	]) {
		const answer = await setup([result(over)]).run();
		expect(answer).toMatchObject({ status: "completed", output: undefined });
	}
});

it.each([
	["it exits without a result", [{ exit: 1 }]],
	["it prints something else", [{ print: "Segmentation fault\n{broken\n" }]],
	["its result has another shape", [{ print: { type: "result" } }]],
])("reports a crash when %s", async (_case, scenario) => {
	expect(await setup(scenario).run()).toEqual({
		status: "failed",
		kind: "crashed",
		usage: "unknown",
	});
});

it("says so when Claude Code is not installed", async () => {
	const { root } = setup([]);
	const provider = claudeCode({ credential: "K", command: "/no/such/claude" });
	const answer = provider.run(
		{ limits: {}, task: "implement", instructions: "", prompt: "" } as never,
		{
			directory: root,
			environment: { HOME: root, K: "k" },
			signal: new AbortController().signal,
		},
	);
	// The contract reports this as a crash, with the reason.
	await expect(answer).rejects.toThrow("ENOENT");
});

it("uses nothing without its credential", async () => {
	expect(await setup([]).run("")).toEqual({
		status: "failed",
		kind: "no-credential",
		usage: nothingUsed,
	});
});

/** A process that has ended can stay listed until somebody collects it. */
const isAlive = (pid: number) => {
	try {
		return !/\) Z /.test(readFileSync(`/proc/${pid}/stat`, "utf8"));
	} catch {
		return false;
	}
};

it.each([
	["a child", {}],
	["a child in a group of its own", { detached: true }],
	["a child that holds the output open", { detached: true, holdsOutput: true }],
])("leaves %s behind neither when it ends nor when it is stopped", async (_case, options) => {
	const { root } = setup([]);
	for (const last of [result(), { hang: true }]) {
		const file = join(root, `child-${roots.length}`);
		const { run, controller } = setup([{ child: file, ...options }, last]);
		const running = run().catch(() => "stopped");
		while (!existsSync(file)) await wait(20);
		if ("hang" in last) controller.abort(Error("time is up"));
		const outcome = await running;
		expect(outcome === "stopped").toBe("hang" in last);
		await wait(50);
		expect(isAlive(Number(readFileSync(file, "utf8")))).toBe(false);
	}
});
