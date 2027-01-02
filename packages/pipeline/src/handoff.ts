import { z } from "zod";
import type { RunLimits } from "../../budget/src/index.js";
import { operationOf, type RunDescription } from "../../claims/src/index.js";
import type { ProjectConfig } from "../../config/src/index.js";
import {
	type ExecutionRequest,
	executionRequestSchema,
} from "../../execution/src/index.js";
import {
	type assembleInstructions,
	provenanceSchema,
} from "../../instructions/src/index.js";
import { effectivePermissions } from "../../policy/src/index.js";

const runSchema = z.strictObject({
	request: executionRequestSchema,
	provenance: provenanceSchema,
});
export type HandedRun = z.infer<typeof runSchema>;

/**
 * What a trusted job hands to the jobs that run agents, and to the one after
 * them. Each run gets a machine of its own. All of them concern the same
 * ticket, task and commit.
 */
export const handoffSchema = z.strictObject({
	version: z.literal(1),
	runs: z.array(runSchema).min(1).max(20),
});
export type Handoff = z.infer<typeof handoffSchema>;

export type Assemble = (
	task: Pick<
		Parameters<typeof assembleInstructions>[0],
		"agent" | "task" | "ticket" | "change"
	>,
) => ReturnType<typeof assembleInstructions>;

/** Time limits that come from the workflow around the runs. */
export type Times = {
	/** The most time the job that runs an agent leaves it. */
	runtimeSeconds: number;
	/** The most time all jobs of a run can take, waiting for machines included. */
	holdSeconds: number;
};

/** Describes one run completely, from what a claim granted. */
export function handRun(input: {
	config: ProjectConfig;
	assemble: Assemble;
	times: Times;
	limits: RunLimits;
	task: Parameters<Assemble>[0];
	run: Pick<ExecutionRequest, "runId" | "base" | "canEdit">;
}): HandedRun {
	const { config, assemble, times, limits, task, run } = input;
	const { instructions, prompt, provenance } = assemble(task);
	const { model } = config.execution;
	return runSchema.parse({
		request: {
			version: 1,
			...run,
			ticket: task.ticket.number,
			task: task.task,
			agent: task.agent,
			...(task.change && { against: task.change.against }),
			...(task.change?.conflict && { merge: task.change.conflict.theirs }),
			instructions,
			prompt,
			...(model && { model }),
			limits: {
				...limits,
				runtimeSeconds: limits.runtimeSeconds ?? times.runtimeSeconds,
			},
		},
		provenance,
	});
}

/** What the audit records say about a run. The texts stay out of them. */
export function describeRun(
	config: ProjectConfig,
	{ request, provenance }: HandedRun,
): RunDescription {
	const { runId, base, model, limits } = request;
	const { agent, task, ticket, ...instructions } = provenance;
	const role = operationOf[task] === "review" ? "reviewer" : "implementer";
	return {
		runId,
		agent,
		task,
		permissions: effectivePermissions(config)[role],
		provider: config.execution.provider,
		...(model !== undefined && { model }),
		limits,
		revision: base,
		contentDigest: ticket.contentDigest,
		...instructions,
	};
}

/** For a run that ended before an agent started. */
export { nothingUsed } from "../../budget/src/index.js";

export const messageOf = (error: unknown) =>
	error instanceof Error ? error.message : String(error);

/** A review is a part of the workflow attempt that started it. */
export const reviewRunId = (runId: string, agent: string) =>
	`${runId}/${agent}`;
/** The workflow attempt that a run belongs to. */
export function attemptOf(runId: string) {
	const [attempt = ""] = runId.split("/");
	const [, workflow, number] = /^(.*)-(\d+)$/.exec(attempt) ?? [];
	return { id: attempt, workflow, number: Number(number) };
}
