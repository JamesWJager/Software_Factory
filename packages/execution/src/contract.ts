import { z } from "zod";
import { usageSchema } from "../../budget/src/index.js";

const text = z.string().trim().min(1);
const commit = z.string().regex(/^[a-f0-9]{40}$/);
const count = z.number().int().nonnegative();

/**
 * What a trusted job hands to a run. It holds everything the run may know, so
 * the job that runs an agent has to ask nobody and needs no access to GitHub.
 */
export const runRequestSchema = z.strictObject({
	version: z.literal(1),
	runId: text,
	ticket: z.number().int().positive(),
	task: z.enum(["implement"]),
	/** The specialist that does the work. */
	agent: text,
	/** The commit the run works on. */
	base: commit,
	/** Without this, nothing the agent changes is handed over. */
	canEdit: z.boolean(),
	/** Written or approved by people with authority. */
	instructions: text,
	/** The task. It can quote words that anybody wrote. */
	prompt: text,
	model: text.optional(),
	limits: z.strictObject({
		runtimeSeconds: z.number().int().positive(),
		tokens: count.optional(),
		requests: count.optional(),
		aiCost: z.number().nonnegative().optional(),
	}),
});
export type RunRequest = z.infer<typeof runRequestSchema>;

/** What an agent has to answer for each task. */
export const resultSchemas = {
	implement: z.discriminatedUnion("status", [
		z.strictObject({
			status: z.literal("completed"),
			title: text.max(200),
			description: text.max(20_000),
		}),
		/** The work needs these tickets first. */
		z.strictObject({
			status: z.literal("blocked"),
			by: z.array(z.number().int().positive()).min(1).max(20),
			reason: text.max(2_000),
		}),
	]),
};
export type RunResult = z.infer<
	(typeof resultSchemas)[keyof typeof resultSchemas]
>;

export const runReportSchema = z.strictObject({
	version: z.literal(1),
	runId: text,
	/** "infrastructure-failure" says nothing about the work, so it is retried. */
	outcome: z.enum(["succeeded", "rejected", "infrastructure-failure"]),
	/** Why it did not succeed. */
	reason: text.max(500).optional(),
	/** "unknown" after a crash, which is charged as everything it was given. */
	usage: z.union([usageSchema, z.literal("unknown")]),
	estimated: z.literal(true).optional(),
	result: z.union(Object.values(resultSchemas)).optional(),
	/** Whether a commit was handed over beside this report. */
	hasChange: z.boolean(),
});
export type RunReport = z.infer<typeof runReportSchema>;

/** The files a run leaves for the job that validates them. */
export const reportFile = "report.json";
export const changeFile = "change.bundle";

export type ProviderResult =
	| {
			status: "completed";
			/** Whatever the agent answered. Nobody has checked it. */
			output: unknown;
			usage: RunReport["usage"];
			estimated?: true;
	  }
	| {
			status: "failed";
			kind: "outage" | "rate-limited" | "crashed";
			usage: RunReport["usage"];
	  };

export type Workspace = {
	/** A copy of the project that is deleted after the run. */
	directory: string;
	/** All variables an agent's processes may see. */
	environment: Record<string, string>;
	/** Fires when the run has to stop. */
	signal: AbortSignal;
};

/** Runs an agent. Providers differ in how, but not in what they may return. */
export type ExecutionProvider = {
	id: string;
	/** Variables the provider itself needs, such as its own credential. */
	secrets?: string[];
	run(request: RunRequest, workspace: Workspace): Promise<ProviderResult>;
};
