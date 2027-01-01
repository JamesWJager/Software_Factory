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
/** A ticket here by its number, or one elsewhere as `owner/repository#7`. */
const prerequisite = z.union([
	number,
	z.string().regex(/^[\w.-]+\/[\w.-]+#[1-9]\d*$/),
]);
export type Prerequisite = z.infer<typeof prerequisite>;
const commit = z.string().regex(/^[a-f0-9]{40}$/);

export const ticketRecordSchema = z.strictObject({
	ticket: number,
	state: z.enum(Object.keys(ticketStates) as [TicketState, ...TicketState[]]),
	/** The run that owns the ticket while work is in progress. */
	runId: text.optional(),
	pullRequest: number.optional(),
	/** The commit under consideration: every decision applies to it alone. */
	head: commit.optional(),
	/** Commits the branch had before `head`. */
	pastHeads: z.array(commit).optional(),
	mergeCommit: commit.optional(),
	/** Earlier merges for this ticket, whose verification failed. */
	pastMerges: z.array(commit).optional(),
	/** Tickets that must be completed first. */
	blockedBy: z.array(prerequisite).optional(),
	authorizedBy: text.optional(),
	/** The App that passed it on, if GitHub named one. */
	authorizedVia: text.optional(),
	/** The human who approved `head`. */
	approvedBy: text.optional(),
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
	eventSchema("triaged", {
		outcome: z.literal("ready"),
		authorizedBy: text,
		authorizedVia: text.optional(),
	}),
	eventSchema("triaged", { outcome: z.literal("unclear"), question: text }),
	eventSchema("triaged", {
		outcome: z.literal("blocked"),
		by: z.array(prerequisite).min(1),
	}),
	eventSchema("clarified", {}),
	eventSchema("unblocked", {}),
	eventSchema("claimed", { runId: text }),
	/** The run stopped without a result, for example because it went stale. */
	eventSchema("released", { runId: text }),
	/** A prerequisite was found, by a run or before one could start. */
	eventSchema("blocked", {
		runId: text.optional(),
		by: z.array(prerequisite).min(1),
	}),
	eventSchema("failed", { runId: text, attemptsLeft: z.boolean() }),
	eventSchema("published", {
		runId: text,
		pullRequest: number,
		/** The commit the run started from, when the pull request had one. */
		previous: commit.optional(),
		head: commit,
	}),
	/** The run stands by the commit that was reviewed, and gives its reasons. */
	eventSchema("disputed", { runId: text }),
	/** What a decision on a commit rests on has changed since. */
	eventSchema("decision-outdated", { head: commit }),
	/** It cannot be merged, because the default branch changed the same lines. */
	eventSchema("conflicted", { head: commit }),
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
		mergedBy: text.optional(),
	}),
	eventSchema("verified", { mergeCommit: commit, passed: z.boolean() }),
	eventSchema("escalated", { reason: text }),
	eventSchema("returned", { returnedBy: text }),
]);
export type TicketEvent = z.infer<typeof ticketEventSchema>;

/** One step of an execution plan. Nothing here performs it. */
export const plannedOperationSchema = z.union([
	z.strictObject({
		type: z.literal("set-state"),
		state: z.enum(Object.keys(ticketStates) as [TicketState]),
	}),
	z.strictObject({
		type: z.literal("schedule"),
		task: z.enum(["triage", "implement"]),
	}),
	z.strictObject({
		type: z.literal("schedule"),
		task: z.enum(["review", "rework", "verify"]),
		head: commit,
	}),
	z.strictObject({ type: z.literal("ask-reporter"), question: text }),
	z.strictObject({ type: z.literal("request-authorization") }),
	z.strictObject({ type: z.literal("request-approval"), head: commit }),
	/** Says on the commit whether a human can merge it. */
	z.strictObject({
		type: z.literal("set-gate"),
		head: commit,
		/** What was decided, even if the ticket has moved on meanwhile. */
		state: z.enum(Object.keys(ticketStates) as [TicketState]),
		approvedBy: text.optional(),
	}),
	z.strictObject({
		type: z.literal("notify-owner"),
		reason: z.enum([
			"attempts-exhausted",
			"merged-before-ready",
			"review-needed",
			"verification-failed",
		]),
	}),
	z.strictObject({
		type: z.literal("notify-owner"),
		reason: z.literal("escalated"),
		detail: text,
	}),
	/** Tracks the repair of a merge whose checks failed. */
	z.strictObject({
		type: z.literal("open-corrective-ticket"),
		mergeCommit: commit,
	}),
	z.strictObject({ type: z.literal("close-ticket") }),
	/** Says on the ticket and its pull request what the work has cost so far. */
	z.strictObject({ type: z.literal("show-cost") }),
]);
export type PlannedOperation = z.infer<typeof plannedOperationSchema>;
export type ScheduledWork = Extract<PlannedOperation, { type: "schedule" }>;

export type Transition =
	| { kind: "applied"; record: TicketRecord; plan: PlannedOperation[] }
	/** The event was applied before. */
	| { kind: "duplicate" }
	/** The event is about a revision or run the ticket has moved past. */
	| { kind: "stale"; reason: "other-revision" | "other-run" }
	/**
	 * A push was missed. Read the branch, then send `head-changed` from the
	 * recorded head to what it is now. Until then no decision can be relied on.
	 */
	| { kind: "refresh" }
	| {
			kind: "rejected";
			reason: "invalid-transition" | "not-permitted" | "other-pull-request";
	  };

const states = Object.keys(ticketStates) as TicketState[];
const except = (...excluded: TicketState[]) =>
	states.filter((state) => !excluded.includes(state));

const from: Record<TicketEvent["type"], TicketState[]> = {
	triaged: ["needs-triage"],
	clarified: ["needs-info"],
	unblocked: ["blocked"],
	claimed: ["ready-for-agent", "needs-rework"],
	released: ["in-progress"],
	blocked: ["ready-for-agent", "needs-rework", "in-progress"],
	failed: ["in-progress"],
	published: ["in-progress"],
	disputed: ["in-progress"],
	"decision-outdated": ["needs-rework", "needs-approval", "ready-to-merge"],
	conflicted: ["needs-approval", "ready-to-merge"],
	"head-changed": except("verifying", "completed"),
	reviewed: ["in-review", "needs-approval", "ready-to-merge"],
	approved: ["needs-approval"],
	// A human can merge at any time, and the result still needs verification.
	merged: except("verifying", "completed"),
	// A failed verification can be run again.
	verified: ["verifying", "ready-for-human"],
	escalated: except("completed", "ready-for-human"),
	returned: ["ready-for-human"],
};

/**
 * The work that moves a ticket on from where it is, if the autonomy level lets
 * the factory do it. Recovery uses this to start work whose signal was lost.
 */
export function nextWork(
	config: ProjectConfig,
	{ state, head, mergeCommit }: TicketRecord,
): ScheduledWork | undefined {
	const canImplement = authorize(config, "implementer", "edit-files").allowed;
	const canReview = authorize(config, "reviewer", "recommend-approval").allowed;
	const type = "schedule";
	if (state === "needs-triage") return { type, task: "triage" };
	if (state === "ready-for-agent" && canImplement)
		return { type, task: "implement" };
	if (state === "needs-rework" && canImplement && head)
		return { type, task: "rework", head };
	if (state === "in-review" && canReview && head)
		return { type, task: "review", head };
	if (state === "verifying" && mergeCommit)
		return { type, task: "verify", head: mergeCommit };
	return undefined;
}

/** States in which a new commit has to be reviewed. */
const underReview: TicketState[] = [
	"in-review",
	"needs-rework",
	"needs-approval",
	"ready-to-merge",
];

/** States in which a commit was judged, whatever came out. */
const gated: TicketState[] = [
	"needs-rework",
	"needs-approval",
	"ready-to-merge",
];

/** Answers events about a run or revision other than the current one. */
function outdated(
	record: TicketRecord,
	event: TicketEvent,
): Transition | undefined {
	const otherRun = { kind: "stale", reason: "other-run" } as const;
	const otherRevision = { kind: "stale", reason: "other-revision" } as const;
	switch (event.type) {
		case "released":
		case "blocked":
		case "failed":
		case "disputed":
			return record.runId === event.runId ? undefined : otherRun;
		case "published":
			if (record.runId !== event.runId) return otherRun;
			// The push itself may have been noticed before its run reported it.
			return record.head === event.previous || record.head === event.head
				? undefined
				: otherRevision;
		case "reviewed":
		case "decision-outdated":
		case "conflicted":
		case "approved":
			return record.head === event.head ? undefined : otherRevision;
		case "head-changed":
			if (record.head === event.previous) return undefined;
			return record.head === event.head ||
				record.pastHeads?.includes(event.head)
				? otherRevision
				: { kind: "refresh" };
		case "merged":
			// A merge is a fact, even of a commit the factory had not seen.
			return record.mergeCommit === event.mergeCommit ||
				record.pastMerges?.includes(event.mergeCommit)
				? otherRevision
				: undefined;
		case "verified":
			return record.mergeCommit === event.mergeCommit
				? undefined
				: otherRevision;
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
	stored: TicketRecord,
	input: TicketEvent,
): Transition {
	const parsedRecord = ticketRecordSchema.safeParse(stored);
	if (!parsedRecord.success) throw Error("Invalid ticket record");
	const record = parsedRecord.data;
	const parsedEvent = ticketEventSchema.safeParse(input);
	if (!parsedEvent.success) throw Error("Invalid ticket event");
	const event = parsedEvent.data;

	const invalid = { kind: "rejected", reason: "invalid-transition" } as const;
	if (record.handled.includes(event.id)) return { kind: "duplicate" };
	const answer = outdated(record, event);
	if (answer) return answer;
	if (
		"pullRequest" in event &&
		record.pullRequest !== undefined &&
		record.pullRequest !== event.pullRequest
	)
		return { kind: "rejected", reason: "other-pull-request" };
	if (!from[event.type].includes(record.state)) return invalid;

	/** Fields set to undefined are removed from the record. */
	const changed = (
		change: {
			[K in keyof TicketRecord]?: TicketRecord[K] | undefined;
		},
	) =>
		ticketRecordSchema.parse(
			JSON.parse(
				JSON.stringify({
					...record,
					...change,
					handled: [...record.handled, event.id],
				}),
			),
		);
	/** The commit says so as soon as it can be merged, or no longer can. */
	const gate = (next: TicketRecord): PlannedOperation[] => {
		const { state, head, approvedBy } = next;
		const canReview = authorize(config, "reviewer", "recommend-approval");
		const isDecided = gated.includes(state) && canReview.allowed;
		// Taking it back must not depend on what the project allows by now.
		const isTakenBack =
			record.state === "ready-to-merge" &&
			record.head === head &&
			state !== "verifying";
		return head !== undefined && (isDecided || isTakenBack)
			? [
					{
						type: "set-gate",
						head,
						state,
						...(approvedBy !== undefined && { approvedBy }),
					},
				]
			: [];
	};
	/** Moves the ticket and starts the work that its new state calls for. */
	const moveTo = (
		state: TicketState,
		change: Parameters<typeof changed>[0] = {},
		...steps: PlannedOperation[]
	): Transition => {
		// Only work in progress has an owner.
		const next = changed({ runId: undefined, ...change, state });
		const work = nextWork(config, next);
		return {
			kind: "applied",
			record: next,
			plan: [
				{ type: "set-state", state },
				...(work ? [work] : []),
				...steps,
				...gate(next),
			],
		};
	};
	const toHuman = (reason: "attempts-exhausted") =>
		moveTo("ready-for-human", {}, { type: "notify-owner", reason });
	const toRework = () => moveTo("needs-rework", { approvedBy: undefined });
	/** Work starts from the open pull request when there is one. */
	const queue = (change: Parameters<typeof changed>[0] = {}) =>
		record.head !== undefined ? toRework() : moveTo("ready-for-agent", change);
	const newHead = (head: string) => ({
		head,
		approvedBy: undefined,
		...(record.head !== undefined &&
			record.head !== head && {
				pastHeads: [...(record.pastHeads ?? []), record.head],
			}),
	});
	const toReview = (head: string, pullRequest = record.pullRequest) =>
		moveTo(
			"in-review",
			{ ...newHead(head), pullRequest },
			...(authorize(config, "reviewer", "recommend-approval").allowed
				? []
				: [{ type: "notify-owner", reason: "review-needed" } as const]),
		);

	switch (event.type) {
		case "triaged":
			if (event.outcome === "unclear")
				return moveTo(
					"needs-info",
					{},
					{ type: "ask-reporter", question: event.question },
				);
			if (event.outcome === "blocked")
				return moveTo("blocked", { blockedBy: event.by });
			// What a pull request has now decides whether it needs rework at all.
			return record.head !== undefined &&
				authorize(config, "reviewer", "recommend-approval").allowed
				? toReview(record.head)
				: queue({
						authorizedBy: event.authorizedBy,
						authorizedVia: event.authorizedVia,
					});
		case "clarified":
			return moveTo("needs-triage");
		case "unblocked":
			return moveTo("needs-triage", { blockedBy: undefined });
		case "returned":
			// Merged work cannot be reworked, so a fix needs a new pull request.
			return record.mergeCommit === undefined
				? moveTo("needs-triage")
				: moveTo("needs-triage", {
						pullRequest: undefined,
						head: undefined,
						pastHeads: undefined,
						mergeCommit: undefined,
						pastMerges: [...(record.pastMerges ?? []), record.mergeCommit],
					});
		case "claimed":
			return authorize(config, "implementer", "edit-files").allowed
				? moveTo("in-progress", { runId: event.runId })
				: { kind: "rejected", reason: "not-permitted" };
		case "released":
			return queue();
		case "blocked":
			return moveTo("blocked", { blockedBy: event.by });
		case "failed":
			return event.attemptsLeft ? queue() : toHuman("attempts-exhausted");
		case "published":
			return toReview(event.head, event.pullRequest);
		case "disputed":
			return record.head === undefined ? invalid : toReview(record.head);
		case "decision-outdated":
			return toReview(event.head);
		case "conflicted":
			return toRework();
		case "head-changed":
			// A push settles nothing while somebody still has to act first.
			return underReview.includes(record.state)
				? toReview(event.head)
				: {
						kind: "applied",
						record: changed(newHead(event.head)),
						plan: [],
					};
		case "reviewed":
			if (event.verdict === "changes-requested")
				return event.attemptsLeft ? toRework() : toHuman("attempts-exhausted");
			if (record.state !== "in-review") return invalid;
			return event.humanApprovalRequired
				? moveTo(
						"needs-approval",
						{},
						{ type: "request-approval", head: event.head },
					)
				: moveTo("ready-to-merge");
		case "approved":
			return moveTo("ready-to-merge", { approvedBy: event.approvedBy });
		case "merged": {
			const expected =
				record.state === "ready-to-merge" && record.head === event.head;
			const { pullRequest, head, mergeCommit } = event;
			return moveTo(
				"verifying",
				{ pullRequest, head, mergeCommit },
				...(expected
					? []
					: [{ type: "notify-owner", reason: "merged-before-ready" } as const]),
			);
		}
		case "verified":
			return event.passed
				? moveTo("completed", {}, { type: "close-ticket" })
				: moveTo(
						"ready-for-human",
						{},
						{
							type: "open-corrective-ticket",
							mergeCommit: event.mergeCommit,
						},
						{ type: "notify-owner", reason: "verification-failed" },
					);
		case "escalated":
			return moveTo(
				"ready-for-human",
				{},
				{ type: "notify-owner", reason: "escalated", detail: event.reason },
			);
	}
}
