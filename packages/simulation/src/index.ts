import { z } from "zod";
import {
	admitRun,
	emptyLedger,
	type Ledger,
	type RunLimits,
	rejectAttempt,
	settleRun,
	ticketUsage,
} from "../../budget/src/index.js";
import type { ProjectConfig } from "../../config/src/index.js";
import {
	newTicket,
	type PlannedOperation,
	type TicketEvent,
	type TicketState,
	transition,
} from "../../lifecycle/src/index.js";
import type { resolveProjectTeam } from "../../registry/src/index.js";
import {
	type Routing,
	recommendationSchema,
	routeTicket,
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
});
export type Scenario = z.infer<typeof scenarioSchema>;

type Assessment =
	| { kind: "supplied"; value: unknown }
	| {
			kind: "live";
			/** Must name this ticket and the person who agreed to the call. */
			authorization?: { ticket: number; authorizedBy: string };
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
};

export type SimulationReport = {
	ticket: number;
	/** Where the size estimate came from. */
	assessment: "rules" | "supplied" | "live";
	routing: Routing;
	reviewers: string[];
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
	usage: ReturnType<typeof ticketUsage>;
};

function parse<T>(schema: z.ZodType<T>, input: unknown, name: string): T {
	const result = schema.safeParse(input);
	if (result.success) return result.data;
	const fields = result.error.issues.map((i) => i.path.join(".") || "root");
	throw Error(`Invalid ${name}: ${[...new Set(fields)].join(", ")}`);
}

async function recommendationFor(
	ticket: TicketInput,
	assessment: Assessment | undefined,
) {
	if (assessment?.kind !== "live") return assessment?.value;
	const { authorization, assess } = assessment;
	if (
		authorization?.ticket !== ticket.number ||
		!authorization.authorizedBy.trim()
	)
		throw Error(
			`A live assessment of ticket ${ticket.number} needs explicit authorization`,
		);
	return assess(ticket);
}

/** Who would review, as far as the ticket alone can tell. */
function projectReviewers(
	team: SimulationInput["team"],
	routing: Extract<Routing, { kind: "assigned" }>,
) {
	const workers = [routing.lead, ...routing.collaborators];
	const expertise = team.agents
		.filter((agent) => workers.includes(agent.id) && agent.id !== "general")
		.flatMap((agent) => agent.capabilities);
	// Nobody reviews their own work.
	const reviewers = team.agents.filter(
		(agent) => agent.tasks.includes("review") && !workers.includes(agent.id),
	);
	const needed = [
		"reviewer",
		...(routing.risk === "critical" ? ["security"] : []),
		...(routing.complexity === "medium" ? expertise : []),
	];
	const covering = (capability: string) =>
		reviewers.find((agent) => agent.capabilities.includes(capability));
	return [...new Set(needed.flatMap((c) => covering(c)?.id ?? []))];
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
	const ticket = parse(ticketInputSchema, input.ticket, "ticket");
	const scenario = parse(scenarioSchema, input.scenario ?? {}, "scenario");
	const recommendation = await recommendationFor(ticket, assessment);
	const usable = recommendationSchema.safeParse(recommendation);
	const routing = routeTicket(config, team.agents, ticket, recommendation);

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
	/** Applies an event with the real lifecycle. Returns why it cannot go on. */
	function send(body: Body): string | undefined {
		const event = { id: `event-${++step}`, ...body } as TicketEvent;
		const result = transition(config, record, event);
		if (result.kind === "rejected" && result.reason === "not-permitted")
			return `Autonomy level ${config.autonomyLevel} does not implement tickets`;
		if (result.kind !== "applied")
			throw Error(`Simulation cannot apply ${event.type}: ${result.kind}`);
		const { plan } = result;
		const from = record.state;
		record = result.record;
		transitions.push({ event: event.type, from, to: record.state, plan });
		for (const operation of plan)
			if (operation.type === "request-approval")
				humanActions.push("Approve the change");
			else if (operation.type === "notify-owner")
				humanActions.push(
					operation.reason === "review-needed"
						? "Review the pull request"
						: `Take over: ${operation.reason === "escalated" ? operation.detail : operation.reason}`,
				);
		return undefined;
	}

	const attemptsLeft = () =>
		ticketUsage(ledger, ticket.number).attempts < config.budgets.maxAttempts;

	function triage(): string | undefined {
		if (ticket.blockedBy?.length) {
			send({ type: "triaged", outcome: "blocked", by: ticket.blockedBy });
			return `Waiting for ${ticket.blockedBy.map((n) => `#${n}`).join(", ")}`;
		}
		if (routing.kind === "unclear") {
			const { question } = routing;
			send({ type: "triaged", outcome: "unclear", question });
			return `Waiting for an answer from ${routing.returnTo}`;
		}
		if (routing.kind === "decompose") {
			send({ type: "escalated", reason: "split the ticket" });
			return "The work is too large for one ticket";
		}
		if (routing.kind === "human") {
			send({ type: "escalated", reason: "no fitting agent" });
			return routing.reason;
		}
		const { authorizedBy } = ticket;
		if (authorizedBy === undefined)
			return "Nobody with authority has approved this work";
		return send({ type: "triaged", outcome: "ready", authorizedBy });
	}

	function implement(): string | undefined {
		const runId = `run-${step}`;
		const request = { runId, ticket: ticket.number, at } as const;
		const admission = admitRun(config, ledger, {
			...request,
			role: "implementer",
		});
		if (!admission.admitted)
			return `Over budget: ${admission.reasons.join(", ")}`;
		const stopped = send({ type: "claimed", runId });
		if (stopped) return stopped;
		ledger = admission.ledger;
		runLimits ??= admission.limits;
		const outcome = scenario.runs.shift() ?? "succeeded";
		const usage = {
			tokens: 0,
			requests: 0,
			aiCost: 0,
			infrastructureCost: 0,
			generatedTickets: 0,
		};
		ledger = settleRun(ledger, { runId, outcome, usage });
		if (outcome === "infrastructure-failure")
			return send({ type: "released", runId });
		if (outcome === "rejected")
			return send({ type: "failed", runId, attemptsLeft: attemptsLeft() });
		const head = fakeCommit(step + 1);
		const previous = record.head === undefined ? {} : { previous: record.head };
		return send({ type: "published", runId, pullRequest, head, ...previous });
	}

	function review(head: string): string | undefined {
		const verdict = scenario.reviews.shift() ?? "approved";
		const last = ledger.runs.at(-1);
		if (verdict === "changes-requested" && last)
			ledger = rejectAttempt(ledger, last.runId);
		return send({
			type: "reviewed",
			head,
			verdict,
			humanApprovalRequired:
				routing.kind === "assigned" && routing.humanApproval,
			attemptsLeft: attemptsLeft(),
		});
	}

	/** Plays the part of whoever acts next, or says why nobody will. */
	function advance(): string | undefined {
		const { head, mergeCommit } = record;
		switch (record.state) {
			case "needs-triage":
				return triage();
			case "ready-for-agent":
			case "needs-rework":
				return implement();
			case "in-review":
				return head === undefined ? "Nothing to review" : review(head);
			case "needs-approval":
				return head === undefined
					? "Nothing to approve"
					: send({ type: "approved", head, approvedBy: "a human" });
			case "ready-to-merge":
				if (head === undefined) return "Nothing to merge";
				humanActions.push("Merge the pull request");
				return send({
					type: "merged",
					pullRequest,
					head,
					mergeCommit: fakeCommit(step + 1),
				});
			case "verifying":
				return mergeCommit === undefined
					? "Nothing to verify"
					: send({
							type: "verified",
							mergeCommit,
							passed: scenario.verification === "passed",
						});
			default:
				return "";
		}
	}
	let stoppedBecause: string | undefined;
	while (stoppedBecause === undefined) stoppedBecause = advance();

	return {
		ticket: ticket.number,
		assessment: usable.success ? (assessment?.kind ?? "rules") : "rules",
		routing,
		reviewers:
			routing.kind === "assigned" ? projectReviewers(team, routing) : [],
		checks,
		...(runLimits && { runLimits }),
		transitions,
		humanActions,
		outcome: record.state,
		...(stoppedBecause && { stoppedBecause }),
		usage: ticketUsage(ledger, ticket.number),
	};
}
