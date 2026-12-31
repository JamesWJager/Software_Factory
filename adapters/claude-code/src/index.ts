import { existsSync, lstatSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { nothingUsed } from "../../../packages/budget/src/index.js";
import {
	answerSchemas,
	type ExecutionProvider,
	type ExecutionRequest,
	exceededLimit,
	type ProviderResult,
} from "../../../packages/execution/src/index.js";
import { runLines } from "./process.js";

/** The version this adapter was checked with, and the one to install. */
export const claudeCodeVersion = "2.1.358";

const count = z.number().int().nonnegative();
const tokensSchema = z
	.object({
		input_tokens: count,
		output_tokens: count,
		cache_creation_input_tokens: count.nullish(),
		cache_read_input_tokens: count.nullish(),
	})
	.transform((usage) => ({
		read:
			usage.input_tokens +
			(usage.cache_creation_input_tokens ?? 0) +
			(usage.cache_read_input_tokens ?? 0),
		written: usage.output_tokens,
	}));
const messageSchema = z.union([
	z.object({
		type: z.literal("assistant"),
		message: z.object({ id: z.string(), usage: tokensSchema }),
		error: z.string().nullish(),
	}),
	// The finished message holds only a first guess at how much was written.
	z.object({
		type: z.literal("stream_event"),
		parent_tool_use_id: z.string().nullish(),
		event: z.union([
			z.object({
				type: z.literal("message_start"),
				message: z.object({ id: z.string(), usage: tokensSchema }),
			}),
			z.object({
				type: z.literal("message_delta"),
				usage: z.object({ output_tokens: count }),
			}),
		]),
	}),
	z.object({
		type: z.literal("system"),
		subtype: z.literal("api_retry"),
		error: z.string(),
		attempt: z.number(),
	}),
	z.object({
		type: z.literal("result"),
		subtype: z.string(),
		is_error: z.boolean(),
		total_cost_usd: z.number().nonnegative(),
		usage: tokensSchema,
		structured_output: z.object({ result: z.unknown() }).nullish(),
	}),
]);
type Message = z.infer<typeof messageSchema>;
type Result = Extract<Message, { type: "result" }>;

/**
 * Claude Code keeps the agent's commands from writing these. Where one does not
 * exist, its sandbox leaves an empty file, which is no work of the agent.
 */
const guardedFiles = [
	".env",
	...["development", "production", "test"].flatMap((name) => [
		`.env.${name}`,
		`.env.${name}.local`,
	]),
	".env.local",
	".gitmodules",
	".npmrc",
	".yarnrc",
	".yarnrc.yml",
	"bunfig.toml",
	"package.json",
	"package-lock.json",
	"pnpm-lock.yaml",
	"yarn.lock",
];

/** Lines that are not messages this adapter needs are left alone. */
function readMessage(line: string): Message | undefined {
	try {
		return messageSchema.safeParse(JSON.parse(line)).data;
	} catch {
		return undefined;
	}
}

function kindOf(error: string | undefined) {
	switch (error) {
		case "rate_limit":
			return "rate-limited";
		case "authentication_failed":
		case "oauth_org_not_allowed":
		case "account_on_hold":
		case "billing_error":
		case "cloud_credential_error":
		case "model_not_found":
			return "misconfigured";
		default:
			return "outage";
	}
}

/** Failures of this one request, which would fail again. */
const problems: Record<string, string> = {
	invalid_request: "The model's service refused the request",
	max_output_tokens: "The model's answer was longer than it allows",
};

/**
 * Claude Code on the command line. It gets its instructions, task and limits
 * from the request alone: nothing the project brings along is loaded, because
 * a ticket's change could have put it there. `credential` names the variable
 * with an API key or a subscription token.
 */
export function claudeCode({
	credential,
	command = "claude",
}: {
	credential: string;
	command?: string;
}): ExecutionProvider {
	return {
		id: "claude-code",
		secrets: [credential],
		async run(request, { directory, environment, signal }) {
			const { [credential]: key, ...others } = environment;
			if (!key)
				return { status: "failed", kind: "no-credential", usage: nothingUsed };
			const isSubscription = key.startsWith("sk-ant-oat");
			// Inside the project they would become part of the change.
			if (!others.HOME) throw Error("HOME is not set");
			const instructions = join(others.HOME, "instructions.md");
			writeFileSync(instructions, request.instructions);
			const use = meter(request.limits);
			let result: Result | undefined;
			let error: string | undefined;

			const absent = guardedFiles
				.map((name) => join(directory, name))
				.filter((path) => !existsSync(path));

			const ended = await runLines({
				command,
				args: [
					// Bare mode is the leaner one, but does not read subscriptions.
					isSubscription ? "--safe-mode" : "--bare",
					...argumentsFor(request, instructions),
				],
				cwd: directory,
				environment: {
					...others,
					[isSubscription ? "CLAUDE_CODE_OAUTH_TOKEN" : "ANTHROPIC_API_KEY"]:
						key,
					// Commands the agent runs do not get the credential.
					CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: "1",
					// A task that ends later would replace the answer.
					CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1",
					CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
					DISABLE_AUTOUPDATER: "1",
				},
				input: request.prompt,
				signal,
				onLine(line) {
					const message = readMessage(line);
					if (message?.type === "result") result = message;
					else if (message)
						error =
							message.type === "stream_event"
								? undefined
								: (message.error ?? undefined);
					// Claude Code would go on trying until the time is up.
					if (message?.type === "system" && message.attempt > 1)
						return kindOf(message.error) !== "misconfigured";
					if (message?.type !== "assistant" && message?.type !== "stream_event")
						return true;
					use.add(message);
					return use.exceeded() === undefined;
				},
			}).catch((reason: unknown) => {
				// Time ran out while the service was not answering.
				if (signal.aborted && error && !(error in problems)) return undefined;
				throw reason;
			});
			for (const path of absent)
				if (lstatSync(path, { throwIfNoEntry: false })?.size === 0)
					rmSync(path, { force: true });
			if (error && (!ended || (!result && kindOf(error) === "misconfigured")))
				return {
					status: "failed",
					kind: kindOf(error),
					detail: error,
					// A service that refused the first request did no work.
					usage:
						kindOf(error) === "misconfigured" && use.used().tokens === 0
							? nothingUsed
							: "unknown",
				};
			if (!result && !use.exceeded())
				return {
					status: "failed",
					kind: "crashed",
					...(ended?.errors && { detail: ended.errors }),
					usage: "unknown",
				};
			return conclude(result, error, use, request.limits);
		},
	};
}

function argumentsFor(
	{ task, canEdit, model, limits }: ExecutionRequest,
	instructions: string,
) {
	const reading = ["Read", "Glob", "Grep", "Bash"];
	// The API accepts only an object at the top, and answers can be a choice.
	const { $schema: _, ...schema } = z.toJSONSchema(
		z.object({ result: answerSchemas[task] }),
		{ target: "draft-7" },
	);
	return [
		"--print",
		"--verbose",
		"--output-format",
		"stream-json",
		"--include-partial-messages",
		"--json-schema",
		JSON.stringify(schema),
		"--append-system-prompt-file",
		instructions,
		"--tools",
		[...reading, ...(canEdit ? ["Edit", "Write"] : [])].join(","),
		"--allowedTools",
		// This rule covers every tool that edits, and only inside the project.
		[...reading, ...(canEdit ? ["Edit(./**)"] : [])].join(","),
		// Nobody is there to ask, so whatever is not allowed is refused.
		"--permission-prompts",
		"none",
		"--setting-sources",
		"user",
		"--strict-mcp-config",
		"--no-session-persistence",
		...(model ? ["--model", model] : []),
		...(limits.aiCost !== undefined
			? ["--max-budget-usd", String(limits.aiCost)]
			: []),
	];
}

type Tokens = z.infer<typeof tokensSchema>;
type Metered = Extract<Message, { type: "assistant" | "stream_event" }>;

/** Adds up what a run uses, since Claude Code itself limits only the cost. */
function meter(limits: ExecutionRequest["limits"]) {
	// One request to the model appears as several messages.
	const requests = new Map<string, number>();
	const raise = (id: string, { read, written }: Tokens) =>
		void requests.set(id, Math.max(read + written, requests.get(id) ?? 0));
	// The agent and each of its helpers have one request at a time.
	const open = new Map<string, { id: string; read: number }>();
	const used = () => ({
		tokens: [...requests.values()].reduce((a, b) => a + b, 0),
		requests: requests.size,
		aiCost: 0,
		infrastructureCost: 0,
		generatedTickets: 0,
	});
	return {
		add(message: Metered) {
			if (message.type === "assistant")
				return raise(message.message.id, message.message.usage);
			const { event, parent_tool_use_id: helper } = message;
			if (event.type === "message_start") {
				const { id, usage } = event.message;
				open.set(helper ?? "", { id, read: usage.read });
				return raise(id, usage);
			}
			const request = open.get(helper ?? "");
			if (request)
				raise(request.id, {
					read: request.read,
					written: event.usage.output_tokens,
				});
		},
		used,
		exceeded: () => exceededLimit(used(), limits),
	};
}

function conclude(
	result: Result | undefined,
	error: string | undefined,
	use: ReturnType<typeof meter>,
	limits: ExecutionRequest["limits"],
): ProviderResult {
	const stopped =
		use.exceeded() ??
		(result?.subtype === "error_max_budget_usd" ? "aiCost" : undefined);
	const counted = use.used();
	const total = result ? result.usage.read + result.usage.written : 0;
	// A run that was stopped says nothing of its cost, so it may be all of it.
	const aiCost = result?.total_cost_usd ?? limits.aiCost;
	const spent = {
		usage:
			aiCost === undefined
				? ("unknown" as const)
				: {
						...counted,
						// Work by helpers of the agent can show up only in the total.
						tokens: Math.max(counted.tokens, total),
						aiCost,
					},
		// Claude Code computes costs itself. The bill can differ.
		estimated: true as const,
	};
	const without = { status: "completed", output: undefined, ...spent } as const;
	if (stopped) return { ...without, stoppedAt: stopped };
	if (result?.subtype === "error_during_execution")
		return { status: "failed", kind: "crashed", ...spent };
	if (result?.is_error && result.subtype === "success") {
		const problem = error && problems[error];
		if (problem) return { ...without, problem };
		return {
			status: "failed",
			kind: kindOf(error),
			...(error && { detail: error }),
			...spent,
		};
	}
	return {
		status: "completed",
		output: result?.structured_output?.result,
		...spent,
	};
}
