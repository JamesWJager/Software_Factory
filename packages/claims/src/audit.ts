import { z } from "zod";
import { limitsSchema, settlementSchema } from "../../budget/src/index.js";
import { decisionSchema } from "../../execution/src/index.js";
import type { TicketEvent, TicketRecord } from "../../lifecycle/src/index.js";
import { redact } from "../../secrets/src/index.js";
import type { HeldBack } from "../../switches/src/index.js";
import type { Adjudication } from "./documents.js";

const text = z.string().min(1);
const at = z.iso.datetime();
const commit = z.string().regex(/^[a-f0-9]{40}$/);
const digest = z.string().regex(/^[a-f0-9]{64}$/);

const runStartedSchema = z.strictObject({
	type: z.literal("run-started"),
	at,
	runId: text,
	task: text,
	agent: text,
	/** Who authorized the work. */
	initiator: text.optional(),
	/** The App that passed that on, if GitHub named one. */
	initiatedVia: text.optional(),
	/** What the agent's role may do. */
	permissions: z.array(text),
	provider: text,
	/** Absent when the project leaves the choice to the provider. */
	model: text.optional(),
	limits: limitsSchema,
	/** The commit that the run works on. */
	revision: commit,
	projectRevision: commit,
	factoryRevision: commit,
	skillsRevision: commit,
	/** The agent's definition, skills and guidance, as the agent got them. */
	sources: z.array(
		z.strictObject({
			kind: text,
			name: text,
			origin: text,
			version: text.optional(),
			digest,
		}),
	),
	instructionsDigest: digest,
	promptDigest: digest,
	/** Of the words that were authorized. */
	contentDigest: digest,
});
/** What is known about a run before it begins. */
export type RunDescription = Omit<
	z.infer<typeof runStartedSchema>,
	"type" | "at" | "initiator" | "initiatedVia"
>;

/** A switch that stopped something, as GitHub reported it at that moment. */
const heldBySchema = z.strictObject({
	switch: text,
	value: z.string(),
	/** When somebody last changed it. GitHub does not say who. */
	changedAt: at,
});

/** What can become of a merge that the factory planned. */
const mergeOutcomes = [
	"merged",
	/** Something changed first, so the factory did not ask for it. */
	"withdrawn",
	/** GitHub said no to this commit, or it is not the factory's to merge. */
	"refused",
	/** The answer got lost, and GitHub shows that nothing was merged. */
	"not-merged",
	/** Nothing shows what happened, so a person has to look. */
	"unknown",
	/** A person has looked, and closed the ticket or handed it back. */
	"settled-by-person",
] as const;
export type MergeOutcome = (typeof mergeOutcomes)[number];

const entrySchema = z.discriminatedUnion("type", [
	/** Something that moved the ticket. */
	z.strictObject({
		type: z.literal("event"),
		at,
		event: text,
		/** Names the evidence, such as a run, a review or a set of checks. */
		id: text,
		/** The person who decided it. Otherwise it was the factory. */
		by: text.optional(),
		/** The App that passed on an authorization for that person. */
		via: text.optional(),
		runId: text.optional(),
		from: text,
		to: text,
		pullRequest: z.number().int().positive().optional(),
		revision: commit.optional(),
		mergeCommit: commit.optional(),
		detail: text.optional(),
	}),
	runStartedSchema,
	settlementSchema.extend({
		type: z.literal("run-ended"),
		at,
		/** What came of it, or why nothing did. */
		detail: text.optional(),
		heldBy: heldBySchema.optional(),
	}),
	/** What an agent with no part in a change decided about its disputes. */
	z.strictObject({
		type: z.literal("adjudicated"),
		at,
		runId: text,
		agent: text,
		revision: commit,
		decisions: z.array(
			z.strictObject({
				/** Who found it. */
				agent: text,
				path: text,
				line: z.number().int().positive().optional(),
				problem: text,
				decision: decisionSchema.shape.decision,
				reason: text,
			}),
		),
		/** What the agent says that it looked at. */
		summary: text,
	}),
	/** What could not be done, because a switch was off. */
	z.strictObject({
		type: z.literal("held-back"),
		at,
		operation: text,
		revision: commit.optional(),
		heldBy: heldBySchema,
	}),
	/** Why a change qualified, saved before the factory asks for its merge. */
	z.strictObject({
		type: z.literal("merge-planned"),
		at,
		/** Names the attempt. Its end has the same. */
		id: text,
		pullRequest: z.number().int().positive(),
		revision: commit,
		/** The branch, and its latest commit at that moment. */
		target: text,
		targetRevision: commit,
		method: text,
		/** Who authorized the work, and who approved exactly this commit. */
		initiator: text.optional(),
		approvedBy: text.optional(),
		/** Of the words that were authorized. */
		contentDigest: digest.optional(),
		/** Of the settings and the team that the decision went by. */
		policy: text.optional(),
		reviews: z.array(z.strictObject({ agent: text, runId: text })),
		/** Runs that settled a dispute about this commit. */
		adjudications: z
			.array(z.strictObject({ agent: text, runId: text }))
			.optional(),
		isRepair: z.literal(true).optional(),
		/** It lacked the latest commit of the branch, which the project allows. */
		isBehind: z.literal(true).optional(),
	}),
	z.strictObject({
		type: z.literal("merge-ended"),
		at,
		id: text,
		outcome: z.enum(mergeOutcomes),
		mergeCommit: commit.optional(),
		/** Who merged it, as GitHub reports it. */
		by: text.optional(),
		/** The project's checks that had passed right before. */
		checks: z.array(z.string()).optional(),
		detail: text.optional(),
		heldBy: heldBySchema.optional(),
	}),
]);
export type AuditEntry = z.infer<typeof entrySchema>;

export const auditSchema = z.strictObject({
	version: z.literal(1),
	ticket: z.number().int().positive(),
	/** Entries are only ever added. */
	entries: z.array(entrySchema),
});

/** Text can come from agents and tickets, so it is shortened and cleaned. */
export const auditText = (words: string) => shortened(words, 500);
const shortened = (words: string, most: number) => redact(words).slice(0, most);

/** Describes what an uninvolved agent decided, with its reasons. */
export const adjudicationEntry = (
	{ runId, agent, head, findings }: Adjudication,
	{ summary, decisions }: Omit<NonNullable<Adjudication["result"]>, "at">,
	at: string,
): AuditEntry => ({
	type: "adjudicated",
	at,
	runId,
	agent,
	revision: head,
	decisions: findings.flatMap(({ severity: _, problem, ...finding }, index) => {
		const found = decisions[index];
		if (!found) return [];
		const { decision, reason } = found;
		// Nobody else keeps the reasons, so they stay whole.
		const texts = {
			problem: shortened(problem, 2_000),
			reason: shortened(reason, 2_000),
		};
		return [{ ...finding, ...texts, decision }];
	}),
	summary: shortened(summary, 5_000),
});

/** Names the switch behind a refusal. An outage has none. */
export const switchBehind = ({
	name,
	value,
	changedAt,
}: NonNullable<HeldBack["found"]>) => ({
	switch: name,
	value: auditText(value),
	changedAt: changedAt.toISOString(),
});

/** The person behind an event, as GitHub reported them. */
function personBehind(event: TicketEvent) {
	switch (event.type) {
		case "triaged":
			return event.outcome === "ready" ? event.authorizedBy : undefined;
		case "approved":
			return event.approvedBy;
		case "merged":
			return event.mergedBy;
		case "returned":
			return event.returnedBy;
		default:
			return undefined;
	}
}

/** The App through which that person authorized the work. */
function appBehind(event: TicketEvent) {
	return event.type === "triaged" && event.outcome === "ready"
		? event.authorizedVia
		: undefined;
}

/** Describes an event that was applied to a ticket. */
export function eventEntry(
	event: TicketEvent,
	before: TicketRecord,
	after: TicketRecord,
	now: Date,
): AuditEntry {
	const by = personBehind(event);
	const via = appBehind(event);
	const { pullRequest, head, mergeCommit } = after;
	return {
		type: "event",
		at: now.toISOString(),
		event: event.type,
		id: event.id,
		...(by !== undefined && { by }),
		...(via !== undefined && { via }),
		...("runId" in event && event.runId && { runId: event.runId }),
		from: before.state,
		to: after.state,
		...(pullRequest !== undefined && { pullRequest }),
		...(head !== undefined && { revision: head }),
		...(mergeCommit !== undefined && { mergeCommit }),
		...(event.type === "escalated" && { detail: auditText(event.reason) }),
		...(event.type === "verified" && {
			detail: event.passed ? "passed" : "failed",
		}),
		...(event.type === "reviewed" && { detail: event.verdict }),
	};
}
