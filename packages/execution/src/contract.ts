import { z } from "zod";
import { limitsSchema, settlementSchema } from "../../budget/src/index.js";
import { megabyte } from "../../git/src/index.js";

const text = z.string().trim().min(1);
const commit = z.string().regex(/^[a-f0-9]{40}$/);

/** The tasks that a run of an agent can have. */
export const runTaskSchema = z.enum([
	"implement",
	"rework",
	"review",
	"adjudicate",
]);
export type RunTask = z.infer<typeof runTaskSchema>;

/**
 * What a trusted job hands to a run. It holds everything the run may know, so
 * the job that runs an agent has to ask nobody and needs no access to GitHub.
 */
export const executionRequestSchema = z.strictObject({
	version: z.literal(1),
	runId: text,
	ticket: z.number().int().positive(),
	task: runTaskSchema,
	/** The specialist that does the work. */
	agent: text,
	/** The commit the run works on. */
	base: commit,
	/** The commit a change under review starts from. The agent can compare. */
	against: commit.optional(),
	/** A commit to merge into the base first. The run resolves the conflicts. */
	merge: commit.optional(),
	/** Without this, nothing the agent changes is handed over. */
	canEdit: z.boolean(),
	/** Written or approved by people with authority. */
	instructions: text,
	/** The task. It can quote words that anybody wrote. */
	prompt: text,
	model: text.optional(),
	limits: limitsSchema.extend({
		/** No job on GitHub can take longer than six hours. */
		runtimeSeconds: z.number().int().positive().max(21_600),
	}),
});
export type ExecutionRequest = z.infer<typeof executionRequestSchema>;

/** From the worst to the least. */
export const severities = ["critical", "major", "minor", "suggestion"] as const;
const blocking: readonly string[] = ["critical", "major"];
/** Whether a finding keeps a change from being merged. */
export const isBlocking = ({ severity }: Pick<Finding, "severity">) =>
	blocking.includes(severity);
/** A problem in a change, with everything somebody needs to act on it. */
export const findingSchema = z.strictObject({
	severity: z.enum(severities),
	path: text.max(500),
	line: z.number().int().positive().optional(),
	/** What goes wrong, and when. */
	problem: text.max(2_000),
	/** What shows it, such as a failing command or the lines involved. */
	evidence: text.max(4_000),
	/** What should happen instead. */
	expected: text.max(2_000),
});
export type Finding = z.infer<typeof findingSchema>;
/** Sorts the worst findings first. */
export const bySeverity = (a: Finding, b: Finding) =>
	severities.indexOf(a.severity) - severities.indexOf(b.severity);
export const placeOf = ({ path, line }: Pick<Finding, "path" | "line">) =>
	line === undefined ? path : `${path}:${line}`;

/** Why the author of a change does not follow a finding. */
const disputeSchema = z.strictObject({
	/** The number that the finding has in the task. */
	finding: z.number().int().positive(),
	reason: text.max(2_000),
});
export type Dispute = z.infer<typeof disputeSchema>;

/** What can come out of a dispute, from an agent that had no part in it. */
export const decisionSchema = z.strictObject({
	/**
	 * `upheld` means that the finding has to be corrected, and `dismissed` that it
	 * keeps nothing from being merged. What is `undecided` goes to a person.
	 */
	decision: z.enum(["upheld", "dismissed", "undecided"]),
	reason: text.max(2_000),
});
export type Decision = z.infer<typeof decisionSchema>;

const blockedAnswer = z.strictObject({
	status: z.literal("blocked"),
	/** The work needs these tickets first. */
	by: z.array(z.number().int().positive()).min(1).max(20),
	reason: text.max(2_000),
});

/** What an agent has to answer for each task. */
export const answerSchemas = {
	implement: z.discriminatedUnion("status", [
		z.strictObject({
			status: z.literal("completed"),
			title: text.max(200),
			description: text.max(20_000),
		}),
		blockedAnswer,
	]),
	rework: z.discriminatedUnion("status", [
		z.strictObject({
			status: z.literal("completed"),
			title: text.max(200),
			description: text.max(20_000),
			disputes: z.array(disputeSchema).max(50),
			/** Files in conflict that are right the way Git left them. */
			kept: z.array(text.max(500)).max(50).optional(),
		}),
		/** The change stays as it is, because every blocking finding is wrong. */
		z.strictObject({
			status: z.literal("disputed"),
			disputes: z.array(disputeSchema).min(1).max(50),
		}),
		blockedAnswer,
	]),
	review: z.strictObject({
		status: z.literal("reviewed"),
		/** What was checked, how, and what could not be. */
		summary: text.max(5_000),
		findings: z.array(findingSchema).max(50),
	}),
	adjudicate: z.strictObject({
		status: z.literal("adjudicated"),
		/** What the decisions rest on. */
		summary: text.max(5_000),
		/** One for each finding, by the number it has in the task. */
		decisions: z
			.array(decisionSchema.extend({ finding: z.number().int().positive() }))
			.min(1)
			.max(50),
	}),
};
export type AgentAnswer = z.infer<
	(typeof answerSchemas)[keyof typeof answerSchemas]
>;

export const executionReportSchema = settlementSchema.extend({
	version: z.literal(1),
	/** Why it did not succeed. */
	reason: text.max(500).optional(),
	answer: z.union(Object.values(answerSchemas)).optional(),
	/** Whether a commit was handed over beside this report. */
	hasChange: z.boolean(),
});
export type ExecutionReport = z.infer<typeof executionReportSchema>;

/** The files a run leaves for the job that validates them. */
export const reportFile = "report.json";
export const changeFile = "change.bundle";
/** All files of a change together, in bytes. */
export const largestChange = 50 * megabyte;

/** Limits on what a provider reports, as opposed to the time a run takes. */
export type LimitName = "tokens" | "requests" | "aiCost";

export type ProviderResult =
	| {
			status: "completed";
			/** Whatever the agent answered. Nobody has checked it. */
			output: unknown;
			/** The limit at which the provider ended the run. */
			stoppedAt?: LimitName;
			/** Why there is no usable output, when the provider knows. */
			problem?: string;
			usage: ExecutionReport["usage"];
			estimated?: true;
	  }
	| {
			status: "failed";
			kind:
				| "outage"
				| "rate-limited"
				| "misconfigured"
				| "no-credential"
				| "crashed";
			/** More about it, for a person. Credentials are taken out of it. */
			detail?: string;
			usage: ExecutionReport["usage"];
			estimated?: true;
	  };

export type Workspace = {
	/** A copy of the project that is deleted after the run. */
	directory: string;
	/** All variables an agent's processes may see. */
	environment: Record<string, string>;
	/** Fires when the run has to stop. */
	signal: AbortSignal;
};

/**
 * Runs an agent. Providers differ in how, but not in what they may return. A
 * provider stops every process it started before it answers, and when `signal`
 * fires. A process that lives on could still write to the workspace.
 */
export type ExecutionProvider = {
	id: string;
	/** Variables the provider itself needs, such as its own credential. */
	secrets?: string[];
	run(request: ExecutionRequest, workspace: Workspace): Promise<ProviderResult>;
};
