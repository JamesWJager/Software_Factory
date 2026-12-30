import type { Prerequisite, TicketEvent } from "../../lifecycle/src/index.js";
import type { Routing } from "./index.js";

/** A bare number is a ticket here. Others already carry their repository. */
export const prerequisiteName = (prerequisite: Prerequisite) =>
	typeof prerequisite === "number" ? `#${prerequisite}` : prerequisite;

type WithoutId<E> = E extends TicketEvent ? Omit<E, "id"> : never;
export type TriageDecision =
	| { kind: "decided"; event: WithoutId<TicketEvent>; reason?: string }
	/** Nothing changes until somebody with authority approves the work. */
	| { kind: "unauthorized" };

/**
 * Turns what is known about a ticket into the event that ends its triage. Open
 * prerequisites come first and authorization last, so a reporter hears about a
 * problem with the ticket itself without waiting for approval.
 */
export function triageTicket(
	ticket: {
		blockedBy?: Prerequisite[] | undefined;
		authorizedBy?: string | undefined;
	},
	routing: Routing,
): TriageDecision {
	const { blockedBy, authorizedBy } = ticket;
	if (blockedBy?.length)
		return {
			kind: "decided",
			event: { type: "triaged", outcome: "blocked", by: blockedBy },
			reason: `Waiting for ${blockedBy.map(prerequisiteName).join(", ")}`,
		};
	switch (routing.kind) {
		case "unclear":
			return {
				kind: "decided",
				event: {
					type: "triaged",
					outcome: "unclear",
					question: routing.question,
				},
				reason: `Waiting for an answer from ${routing.returnTo}`,
			};
		case "decompose":
			return {
				kind: "decided",
				event: { type: "escalated", reason: "Split this into smaller tickets" },
				reason: "The work is too large for one ticket",
			};
		case "human":
			return {
				kind: "decided",
				event: { type: "escalated", reason: routing.reason },
				reason: routing.reason,
			};
		case "assigned":
			return authorizedBy === undefined
				? { kind: "unauthorized" }
				: {
						kind: "decided",
						event: { type: "triaged", outcome: "ready", authorizedBy },
					};
	}
}
