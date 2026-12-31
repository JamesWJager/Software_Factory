import { existsSync, lstatSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import {
	answerSchemas,
	type ExecutionProvider,
	type ExecutionRequest,
	type ProviderResult,
} from "../../../packages/execution/src/index.js";
import { runLines } from "./process.js";

/** The version this adapter was checked with. */
export const claudeCodeVersion = "2.1.358";

const count = z.number().int().nonnegative();
const tokensSchema = z
	.object({
		input_tokens: count,
		output_tokens: count,
		cache_creation_input_tokens: count.nullish(),
		cache_read_input_tokens: count.nullish(),
	})
	.transform(
		(usage) =>
			usage.input_tokens +
			usage.output_tokens +
			(usage.cache_creation_input_tokens ?? 0) +
			(usage.cache_read_input_tokens ?? 0),
	);
const messageSchema = z.union([
	z.object({
		type: z.literal("assistant"),
		message: z.object({ id: z.string(), usage: tokensSchema }),
		error: z.string().nullish(),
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
		case "invalid_request":
			return "misconfigured";
		default:
			return "outage";
	}
}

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
			if (!key) throw Error(`${credential} is not set`);
			const isSubscription = key.startsWith("sk-ant-oat");
			const instructions = join(others.HOME ?? directory, "instructions.md");
			writeFileSync(instructions, request.instructions);
			const use = meter(request.limits);
			let result: Result | undefined;
			let error: string | undefined;

			const absent = guardedFiles
				.map((name) => join(directory, name))
				.filter((path) => !existsSync(path));

			const { errors } = await runLines({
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
					CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
					DISABLE_AUTOUPDATER: "1",
				},
				input: request.prompt,
				signal,
				onLine(line) {
					const message = readMessage(line);
					if (message?.type === "result") result = message;
					else if (message) error = message.error ?? undefined;
					// Claude Code would go on trying until the time is up.
					if (message?.type === "system" && message.attempt > 1)
						return kindOf(message.error) !== "misconfigured";
					if (message?.type !== "assistant") return true;
					use.add(message.message.id, message.message.usage);
					return use.exceeded() === undefined;
				},
			});
			for (const path of absent)
				if (lstatSync(path, { throwIfNoEntry: false })?.size === 0)
					rmSync(path, { force: true });
			if (!result && error && kindOf(error) === "misconfigured")
				return {
					status: "failed",
					kind: "misconfigured",
					detail: error,
					usage: "unknown",
				};
			if (!result && !use.exceeded())
				return {
					status: "failed",
					kind: "crashed",
					...(errors && { detail: errors }),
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
	const tools = [
		"Read",
		"Glob",
		"Grep",
		"Bash",
		...(canEdit ? ["Edit", "Write"] : []),
	].join(",");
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
		"--json-schema",
		JSON.stringify(schema),
		"--append-system-prompt-file",
		instructions,
		"--tools",
		tools,
		"--allowedTools",
		tools,
		// Nobody is there to ask, so whatever is not allowed is refused.
		"--permission-prompts",
		"none",
		"--setting-sources",
		"user",
		"--strict-mcp-config",
		"--no-session-persistence",
		...(model ? ["--model", model] : []),
		...(limits.aiCost ? ["--max-budget-usd", String(limits.aiCost)] : []),
	];
}

/** Adds up what a run uses, since Claude Code itself limits only the cost. */
function meter(limits: ExecutionRequest["limits"]) {
	// One request to the model can appear as several messages.
	const requests = new Map<string, number>();
	const tokens = () => [...requests.values()].reduce((a, b) => a + b, 0);
	return {
		add: (id: string, used: number) =>
			void requests.set(id, Math.max(used, requests.get(id) ?? 0)),
		tokens,
		requests: () => requests.size,
		exceeded: () =>
			limits.tokens !== undefined && tokens() > limits.tokens
				? "tokens"
				: limits.requests !== undefined && requests.size > limits.requests
					? "requests"
					: undefined,
	};
}

function conclude(
	result: Result | undefined,
	error: string | undefined,
	use: ReturnType<typeof meter>,
	limits: ExecutionRequest["limits"],
): ProviderResult {
	const stopped = use.exceeded();
	const usage = {
		// Work by helpers of the agent shows up only in the total.
		tokens: Math.max(use.tokens(), result?.usage ?? 0),
		requests: use.requests(),
		aiCost: result?.total_cost_usd ?? limits.aiCost ?? 0,
		infrastructureCost: 0,
		generatedTickets: 0,
	};
	// Claude Code computes costs itself. The bill can differ.
	const spent = { usage, estimated: true } as const;
	if (stopped)
		return {
			status: "completed",
			output: undefined,
			stoppedAt: stopped,
			...spent,
		};
	if (result?.subtype === "error_max_budget_usd")
		return {
			status: "completed",
			output: undefined,
			stoppedAt: "aiCost",
			...spent,
		};
	if (result?.is_error && result.subtype === "success")
		return {
			status: "failed",
			kind: kindOf(error),
			...(error && { detail: error }),
			usage,
		};
	return {
		status: "completed",
		output: result?.structured_output?.result,
		...spent,
	};
}
