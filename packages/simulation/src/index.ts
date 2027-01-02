import { z } from "zod";
import {
	admitRun,
	emptyLedger,
	type Ledger,
	type RunLimits,
	rejectAttempt,
	type Settlement,
	settleRun,
	ticketUsage,
	usageSchema,
} from "../../budget/src/index.js";
import type { ProjectConfig } from "../../config/src/index.js";
import { parseInput } from "../../contracts/src/index.js";
import {
	newTicket,
	type PlannedOperation,
	type TicketEvent,
	type TicketState,
	transition,
} from "../../lifecycle/src/index.js";
import { authorize } from "../../policy/src/index.js";
import type { resolveProjectTeam } from "../../registry/src/index.js";
import {
	coverReview,
	prerequisiteName,
	type Routing,
	reviewNeeds,
	routeTicket,
	triageTicket,
} from "../../routing/src/index.js";

const text = z.string().trim().min(1);
const number = z.number().int().positive();
export const ticketInputSchema = z.strictObject({
	number,
	title: text,
	body: z.string(),
	author: text,
	/** Who authorized the work. A ticket alone carries no authority. */
	authorizedBy: text.optional(),
	/** Open tickets that must be completed first. */
	blockedBy: z.array(number).optional(),
});
export type TicketInput = z.infer<typeof ticketInputSchema>;

/** What the fake providers answer, in order. They succeed once these run out. */
export const scenarioSchema = z.strictObject({
	runs: z
		.array(z.enum(["succeeded", "rejected", "infrastructure-failure"]))
		.default([]),
	reviews: z.array(z.enum(["approved", "changes-requested"])).default([]),
	verification: z.enum(["passed", "failed"]).default("passed"),
	/** What each run uses. Leave this out to follow the path without costs. */
	usage: z
		.strictObject({
			implementation: usageSchema.partial().default({}),
			review: usageSchema.partial().default({}),
		})
		.optional(),
});
export type Scenario = z.input<typeof scenarioSchema>;

type Assessment =
	| { kind: "supplied"; value: unknown }
	| {
			kind: "live";
			/** Must name this ticket: agreeing to one call agrees to no other. */
			authorization?: { ticket: number };
			assess: (ticket: TicketInput) => Promise<unknown>;
	  };

export type SimulationInput = {
	config: ProjectConfig;
	team: ReturnType<typeof resolveProjectTeam>;
	/** Commands that check a change, as found by discovery. */
	checks: string[];
	ticket: TicketInput;
	scenario?: Partial<Scenario>;
	assessment?: Assessment;
	/** Whether the owner lets the factory merge. Otherwise people do. */
	mergesItself?: boolean;
};

export type SimulationReport = {
	ticket: number;
	/** Where the size estimate came from. */
	assessment: "rules" | "supplied" | "live";
	routing: Routing;
	/** Empty when the autonomy level leaves reviews to people. */
	reviewers: string[];
	/** Expertise a review needs that no other agent on the team has. */
	uncoveredExpertise: string[];
	checks: string[];
	/** What the first run could use. An absent limit means none is configured. */
	runLimits?: RunLimits;
	transitions: {
		event: TicketEvent["type"];
		from: TicketState;
		to: TicketState;
		plan: PlannedOperation[];
	}[];
	humanActions: string[];
	outcome: TicketState;
	stoppedBecause?: string;
	/** Whether the scenario said what runs use. Otherwise costs mean nothing. */
	usageSimulated: boolean;
	usage: ReturnType<typeof ticketUsage>;
};

/** Before there is a change, the agents who will do it show what it touches. */
function likelyNeeds(
	team: SimulationInput["team"],
	{ complexity, risk }: Extract<Routing, { kind: "assigned" }>,
	workers: string[],
) {
	const known = team.agents
		.filter((agent) => workers.includes(agent.id) && agent.id !== "general")
		.flatMap((agent) => agent.capabilities);
	return reviewNeeds({
		complexity,
		critical: risk === "critical",
		expertise: known,
		known,
	});
}

/** Stand-in for a commit: the same step always gets the same one. */
const fakeCommit = (step: number) => step.toString(16).padStart(40, "0");
const at = "2000-01-01T00:00:00Z";
const pullRequest = 1;

/**
 * Follows a ticket from triage to closure with fake providers. The real rules
 * make every decision, and nothing is written, sent or paid for.
 */
export async function simulate(
	input: SimulationInput,
): Promise<SimulationReport> {
	const { config, team, checks, assessment } = input;
	const ticket = parseInput(ticketInputSchema, input.ticket, "ticket");
	const scenario = parseInput(scenarioSchema, input.scenario ?? {}, "scenario");
	if (assessment?.kind === "live") {
		if (assessment.authorization?.ticket !== ticket.number)
			throw Error(
				`A live assessment of ticket ${ticket.number} needs explicit authorization`,
			);
	}
	const byRules = routeTicket(config, team.agents, ticket);
	const triage = triageTicket(ticket, byRules);
	// Spend nothing on a ticket that cannot go ahead whatever the answer is.
	const isWaiting =
		triage.kind === "unauthorized" ||
		(triage.event.type === "triaged" && triage.event.outcome !== "ready");
	const recommendation =
		assessment?.kind === "live"
			? isWaiting
				? undefined
				: await assessment.assess(ticket)
			: assessment?.value;
	const routing = routeTicket(config, team.agents, ticket, recommendation);
	const workers =
		routing.kind === "assigned" ? [routing.lead, ...routing.collaborators] : [];
	const canReview = authorize(config, "reviewer", "recommend-approval").allowed;
	const plan =
		routing.kind === "assigned" && canReview
			? coverReview(
					team.agents,
					workers,
					likelyNeeds(team, routing, workers),
					team.required,
				)
			: { reviewers: [], uncovered: [], independent: true };
	const reviewers = plan.reviewers.map(({ agent }) => agent);

	let record = newTicket(ticket.number);
	let ledger: Ledger = emptyLedger;
	let step = 0;
	const transitions: SimulationReport["transitions"] = [];
	const humanActions: string[] = [];
	let runLimits: RunLimits | undefined;

	type Body = TicketEvent extends infer E
		? E extends TicketEvent
			? Omit<E, "id">
			: never
		: never;
	type Next = { kind: "continue" } | { kind: "stop"; because?: string };
	const stop = (because: string, action?: string): Next => {
		if (action) humanActions.push(action);
		return { kind: "stop", because };
	};
	/** Applies an event with the real lifecycle. */
	function send(body: Body): Next {
		const event = { id: `event-${++step}`, ...body } as TicketEvent;
		const result = transition(config, record, event);
		if (result.kind === "rejected" && result.reason === "not-permitted")
			return stop(
				`Autonomy level ${config.autonomyLevel} does not implement tickets`,
				"Implement the ticket",
			);
		if (result.kind !== "applied")
			throw Error(`Simulation cannot apply ${event.type}: ${result.kind}`);
		const { plan } = result;
		const from = record.state;
		record = result.record;
		transitions.push({ event: event.type, from, to: record.state, plan });
		for (const operation of plan)
			if (operation.type === "request-approval")
				humanActions.push("Approve the change");
			else if (operation.type === "ask-reporter")
				humanActions.push(
					`Get an answer from ${ticket.author}: ${operation.question}`,
				);
			else if (operation.type === "notify-owner")
				humanActions.push(
					operation.reason === "review-needed"
						? "Review the pull request"
						: operation.reason === "escalated"
							? `Take over: ${operation.detail}`
							: `Take over: ${operation.reason}`,
				);
		return { kind: "continue" };
	}

	/** Runs a fake provider under the real budget rules. */
	function spend(
		role: "implementer" | "reviewer",
		runId: string,
		outcome: Settlement["outcome"],
	): string[] {
		const request = { runId, ticket: ticket.number, role, at };
		const admission = admitRun(config, ledger, request);
		if (!admission.admitted) return admission.reasons;
		runLimits ??= admission.limits;
		const used =
			scenario.usage?.[role === "implementer" ? "implementation" : "review"];
		const usage = {
			tokens: 0,
			requests: 0,
			aiCost: 0,
			infrastructureCost: 0,
			generatedTickets: 0,
			...used,
		};
		ledger = settleRun(admission.ledger, { runId, outcome, usage });
		return [];
	}
	const overBudget = (reasons: string[]) =>
		stop(`Over budget: ${reasons.join(", ")}`, "Raise the budget or take over");

	const attemptsLeft = () =>
		ticketUsage(ledger, ticket.number).attempts < config.budgets.maxAttempts;

	function triageAgain(): Next {
		const decision = triageTicket(ticket, routing);
		if (decision.kind === "unauthorized")
			return stop(
				"Nobody with authority has approved this work",
				"Authorize the work",
			);
		const { event, reason } = decision;
		const sent = send(event);
		if (event.type === "triaged" && event.outcome === "blocked")
			humanActions.push(
				...event.by.map(
					(prerequisite) => `Complete ${prerequisiteName(prerequisite)}`,
				),
			);
		return reason ? { kind: "stop", because: reason } : sent;
	}

	let implementation = "";
	function implement(): Next {
		const runId = `run-${step}`;
		const claimed = send({ type: "claimed", runId });
		if (claimed.kind === "stop") return claimed;
		const outcome = scenario.runs.shift() ?? "succeeded";
		const denied = spend("implementer", runId, outcome);
		if (denied.length) {
			send({ type: "released", runId });
			return overBudget(denied);
		}
		if (outcome === "infrastructure-failure")
			return send({ type: "released", runId });
		if (outcome === "rejected")
			return send({ type: "failed", runId, attemptsLeft: attemptsLeft() });
		implementation = runId;
		const head = fakeCommit(step + 1);
		const previous = record.head === undefined ? {} : { previous: record.head };
		return send({ type: "published", runId, pullRequest, head, ...previous });
	}

	function review(head: string): Next {
		if (!plan.independent)
			return stop(
				"Nobody on the team can review this independently",
				"Review the change",
			);
		for (const reviewer of reviewers) {
			const denied = spend("reviewer", `${reviewer}-${step}`, "succeeded");
			if (denied.length) return overBudget(denied);
		}
		const verdict = scenario.reviews.shift() ?? "approved";
		if (verdict === "changes-requested")
			ledger = rejectAttempt(ledger, implementation);
		return send({
			type: "reviewed",
			head,
			verdict,
			humanApprovalRequired:
				routing.kind === "assigned" &&
				(routing.humanApproval || plan.uncovered.length > 0),
			attemptsLeft: attemptsLeft(),
		});
	}

	/** Plays the part of whoever acts next. */
	function advance(): Next {
		const { state, head, mergeCommit } = record;
		if (state === "needs-triage") return triageAgain();
		if (state === "ready-for-agent" || state === "needs-rework")
			return implement();
		if (state === "verifying" && mergeCommit !== undefined)
			return send({
				type: "verified",
				mergeCommit,
				passed: scenario.verification === "passed",
			});
		if (head === undefined) return { kind: "stop" };
		if (state === "in-review") return review(head);
		if (state === "needs-approval")
			return send({ type: "approved", head, approvedBy: "a human" });
		if (state === "ready-to-merge") {
			if (!input.mergesItself) humanActions.push("Merge the pull request");
			return send({
				type: "merged",
				pullRequest,
				head,
				mergeCommit: fakeCommit(step + 1),
			});
		}
		return { kind: "stop" };
	}
	let next: Next = { kind: "continue" };
	while (next.kind === "continue") next = advance();

	return {
		ticket: ticket.number,
		assessment: (routing.assessed && assessment?.kind) || "rules",
		routing,
		reviewers,
		uncoveredExpertise: plan.uncovered.map(({ capability }) => capability),
		checks,
		...(runLimits && { runLimits }),
		transitions,
		humanActions,
		outcome: record.state,
		...(next.because && { stoppedBecause: next.because }),
		usageSimulated: scenario.usage !== undefined,
		usage: ticketUsage(ledger, ticket.number),
	};
}
