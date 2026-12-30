import { z } from "zod";
import type { ProjectConfig } from "../../config/src/index.js";
import { authorize } from "../../policy/src/index.js";

/** Every ticket state and its meaning, in the order work moves through them. */
export const ticketStates = {
	"needs-triage": "Assess scope and eligibility",
	"needs-info": "Await clarification",
	"ready-for-agent": "Eligible for scheduling",
	blocked: "Await a prerequisite",
	"in-progress": "A lead owns implementation or active rework",
	"in-review": "Check the proposed change and review it",
	"needs-rework": "Return findings to the lead",
	"needs-approval": "Await required human approval",
	"ready-to-merge": "All applicable gates passed for the current revision",
	verifying: "Verify the merged change on the development branch",
	completed: "Development verification passed",
	"ready-for-human": "A human must take over or resolve an escalation",
} as const;
export type TicketState = keyof typeof ticketStates;

const text = z.string().trim().min(1);
const number = z.number().int().positive();
const commit = z.string().regex(/^[a-f0-9]{40}$/);

export const ticketRecordSchema = z.strictObject({
	ticket: number,
	state: z.enum(Object.keys(ticketStates) as [TicketState, ...TicketState[]]),
	/** The run that owns the ticket while work is in progress. */
	runId: text.optional(),
	pullRequest: number.optional(),
	/** The commit under consideration: every decision applies to it alone. */
	head: commit.optional(),
	mergeCommit: commit.optional(),
	/** Events already applied, so a repeated delivery changes nothing. */
	handled: z.array(text),
});
export type TicketRecord = z.infer<typeof ticketRecordSchema>;

export const newTicket = (ticket: number): TicketRecord => ({
	ticket,
	state: "needs-triage",
	handled: [],
});

/** `id` identifies the delivery. Callers verify who sent an event beforehand. */
const eventSchema = <T extends string, S extends z.ZodRawShape>(
	type: T,
	shape: S,
) => z.strictObject({ id: text, type: z.literal(type), ...shape });

export const ticketEventSchema = z.union([
	eventSchema("triaged", { outcome: z.literal("ready"), authorizedBy: text }),
	eventSchema("triaged", { outcome: z.literal("unclear"), question: text }),
	eventSchema("triaged", {
		outcome: z.literal("blocked"),
		by: z.array(number).min(1),
	}),
	eventSchema("clarified", {}),
	eventSchema("unblocked", {}),
	eventSchema("claimed", { runId: text }),
	/** The run stopped without a result, for example because it went stale. */
	eventSchema("released", { runId: text }),
	eventSchema("failed", { runId: text, attemptsLeft: z.boolean() }),
	eventSchema("published", { runId: text, pullRequest: number, head: commit }),
	eventSchema("head-changed", { previous: commit, head: commit }),
	/** The combined result of checks and reviews for one commit. */
	eventSchema("reviewed", {
		head: commit,
		verdict: z.enum(["approved", "changes-requested"]),
		humanApprovalRequired: z.boolean(),
		attemptsLeft: z.boolean(),
	}),
	eventSchema("approved", { head: commit, approvedBy: text }),
	eventSchema("merged", {
		pullRequest: number,
		head: commit,
		mergeCommit: commit,
	}),
	eventSchema("verified", { mergeCommit: commit, passed: z.boolean() }),
	eventSchema("escalated", { reason: text }),
	eventSchema("returned", { returnedBy: text }),
]);
export type TicketEvent = z.infer<typeof ticketEventSchema>;

/** One step of an execution plan. Nothing here performs it. */
export type PlannedOperation =
	| { type: "set-state"; state: TicketState }
	| { type: "schedule"; task: "triage" | "implement" }
	| { type: "schedule"; task: "review" | "rework" | "verify"; head: string }
	| { type: "ask-reporter"; question: string }
	| { type: "request-approval"; head: string }
	| { type: "notify-owner"; reason: string }
	| { type: "close-ticket" };

export type Transition =
	| { kind: "applied"; record: TicketRecord; plan: PlannedOperation[] }
	/** The event was applied before. */
	| { kind: "duplicate" }
	/** The event is about a revision or run the ticket has moved past. */
	| { kind: "stale"; reason: "other-revision" | "other-run" }
	| {
			kind: "rejected";
			reason: "invalid-transition" | "not-permitted" | "other-pull-request";
	  };

const from: Record<TicketEvent["type"], TicketState[]> = {
	triaged: ["needs-triage"],
	clarified: ["needs-info"],
	unblocked: ["blocked"],
	claimed: ["ready-for-agent", "needs-rework"],
	released: ["in-progress"],
	failed: ["in-progress"],
	published: ["in-progress"],
	"head-changed": (Object.keys(ticketStates) as TicketState[]).filter(
		(state) => !["verifying", "completed"].includes(state),
	),
	reviewed: ["in-review"],
	approved: ["needs-approval"],
	// A human can merge at any time, and the result still needs verification.
	merged: [
		"in-progress",
		"in-review",
		"needs-rework",
		"needs-approval",
		"ready-to-merge",
		"ready-for-human",
	],
	verified: ["verifying"],
	escalated: (Object.keys(ticketStates) as TicketState[]).filter(
		(state) => !["completed", "ready-for-human"].includes(state),
	),
	returned: ["ready-for-human"],
};

/** States in which a new commit has to be reviewed. */
const underReview: TicketState[] = [
	"in-review",
	"needs-rework",
	"needs-approval",
	"ready-to-merge",
];

/** Whether an event is about a run or revision the ticket has moved past. */
function staleness(record: TicketRecord, event: TicketEvent) {
	switch (event.type) {
		case "released":
		case "failed":
		case "published":
			return record.runId === event.runId ? undefined : "other-run";
		case "reviewed":
		case "approved":
			return record.head === event.head ? undefined : "other-revision";
		case "head-changed":
			return record.head === event.previous ? undefined : "other-revision";
		case "merged":
			// A merge is a fact, even of a commit the factory had not seen.
			return record.mergeCommit === undefined ? undefined : "other-revision";
		case "verified":
			return record.mergeCommit === event.mergeCommit
				? undefined
				: "other-revision";
		default:
			return undefined;
	}
}

/**
 * Decides what an event does to a ticket. It only reads its arguments, so the
 * same record, event and configuration always give the same transition. The
 * caller saves the record and then carries out the plan.
 */
export function transition(
	config: ProjectConfig,
	record: TicketRecord,
	input: TicketEvent,
): Transition {
	const parsed = ticketEventSchema.safeParse(input);
	if (!parsed.success) throw Error("Invalid ticket event");
	const event = parsed.data;
	if (record.handled.includes(event.id)) return { kind: "duplicate" };

	const stale = staleness(record, event);
	if (stale) return { kind: "stale", reason: stale };
	if (
		"pullRequest" in event &&
		record.pullRequest !== undefined &&
		record.pullRequest !== event.pullRequest
	)
		return { kind: "rejected", reason: "other-pull-request" };
	if (!from[event.type].includes(record.state))
		return { kind: "rejected", reason: "invalid-transition" };

	const can = (role: string, operation: string) =>
		authorize(config, role, operation).allowed;
	const moveTo = (
		state: TicketState,
		change: Partial<TicketRecord>,
		...steps: PlannedOperation[]
	): Transition => {
		// Only work in progress has an owner.
		const { runId: _, ...rest } = record;
		return {
			kind: "applied",
			record: {
				...rest,
				...change,
				state,
				handled: [...record.handled, event.id],
			},
			plan: [{ type: "set-state", state }, ...steps],
		};
	};
	const toHuman = (reason: string) =>
		moveTo("ready-for-human", {}, { type: "notify-owner", reason });
	const implementing = (): PlannedOperation[] =>
		can("implementer", "edit-files")
			? [{ type: "schedule", task: "implement" }]
			: [];
	const reworking = (current: string): PlannedOperation[] =>
		can("implementer", "edit-files")
			? [{ type: "schedule", task: "rework", head: current }]
			: [];
	const reviewing = (current: string): PlannedOperation =>
		can("reviewer", "recommend-approval")
			? { type: "schedule", task: "review", head: current }
			: { type: "notify-owner", reason: "review-needed" };
	const queue = () =>
		record.head === undefined
			? moveTo("ready-for-agent", {}, ...implementing())
			: moveTo("needs-rework", {}, ...reworking(record.head));

	switch (event.type) {
		case "triaged":
			if (event.outcome === "unclear")
				return moveTo(
					"needs-info",
					{},
					{
						type: "ask-reporter",
						question: event.question,
					},
				);
			if (event.outcome === "blocked") return moveTo("blocked", {});
			return queue();
		case "clarified":
		case "unblocked":
		case "returned":
			return moveTo("needs-triage", {}, { type: "schedule", task: "triage" });
		case "claimed":
			return can("implementer", "edit-files")
				? moveTo("in-progress", { runId: event.runId })
				: { kind: "rejected", reason: "not-permitted" };
		case "released":
			return queue();
		case "failed":
			return event.attemptsLeft ? queue() : toHuman("attempts-exhausted");
		case "published": {
			const { pullRequest, head: published } = event;
			return moveTo(
				"in-review",
				{ pullRequest, head: published },
				reviewing(published),
			);
		}
		case "head-changed":
			// A push settles nothing while somebody still has to act first.
			if (!underReview.includes(record.state))
				return {
					kind: "applied",
					record: {
						...record,
						head: event.head,
						handled: [...record.handled, event.id],
					},
					plan: [],
				};
			return moveTo("in-review", { head: event.head }, reviewing(event.head));
		case "reviewed":
			if (event.verdict === "changes-requested")
				return event.attemptsLeft
					? moveTo("needs-rework", {}, ...reworking(event.head))
					: toHuman("attempts-exhausted");
			return event.humanApprovalRequired
				? moveTo(
						"needs-approval",
						{},
						{
							type: "request-approval",
							head: event.head,
						},
					)
				: moveTo("ready-to-merge", {});
		case "approved":
			return moveTo("ready-to-merge", {});
		case "merged":
			return moveTo(
				"verifying",
				{ head: event.head, mergeCommit: event.mergeCommit },
				{ type: "schedule", task: "verify", head: event.mergeCommit },
				...(record.state === "ready-to-merge" && record.head === event.head
					? []
					: [{ type: "notify-owner", reason: "merged-before-ready" } as const]),
			);
		case "verified":
			return event.passed
				? moveTo("completed", {}, { type: "close-ticket" })
				: toHuman("verification-failed");
		case "escalated":
			return toHuman(event.reason);
	}
}
