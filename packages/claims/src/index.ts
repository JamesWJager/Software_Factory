import { randomUUID } from "node:crypto";
import {
	count,
	forget,
	type Operations,
	type PausableOperation,
	pauseOf,
	unshownPauses,
	watchSpending,
} from "../../breakers/src/index.js";
import {
	type Admission,
	admitRun,
	aiCostSince,
	costOfTicket,
	type DenialReason,
	explainLimit,
	forgiveRun,
	type Ledger,
	noteLateReport,
	periodOfLimit,
	type RunLimits,
	rejectAttempt,
	renewAttempts,
	type Settlement,
	settleRun,
	ticketUsage,
} from "../../budget/src/index.js";
import type { ProjectConfig } from "../../config/src/index.js";
import {
	type Decision as FindingDecision,
	isBlocking,
	type RunTask,
} from "../../execution/src/index.js";
import {
	newTicket,
	nextWork,
	type Prerequisite,
	type ScheduledWork,
	type TicketEvent,
	type TicketRecord,
	type TicketState,
	type Transition,
	transition,
} from "../../lifecycle/src/index.js";
import { coversMerging, mergeTarget } from "../../policy/src/index.js";
import type { TriageDecision } from "../../routing/src/index.js";
import {
	factOf,
	HeldBack,
	type MayStart,
	type MayWork,
	unlessHeldBack,
} from "../../switches/src/index.js";
import {
	adjudicationEntry,
	auditText,
	eventEntry,
	type RunDescription,
	switchBehind,
} from "./audit.js";
import {
	adjudicationsThatCount,
	afterReview,
	type Contested,
	deadlockOf,
	inOrder,
	withoutDismissed,
} from "./disputes.js";
import {
	type Adjudication,
	type Answer,
	change,
	type Decide,
	type Decision,
	known,
	load,
	loadLine,
	loadOperations,
	logged,
	type Pending,
	type Review,
	type Save,
	type State,
	shortHash,
	type TicketDocument,
	ticketsIn,
} from "./documents.js";
import { withPlaceOf } from "./line.js";
import { mergeKeeper } from "./merging.js";
import { pauseKeeper } from "./pauses.js";
import type {
	Authorization,
	Gate,
	PullRequests,
	Schedule,
	Snapshot,
	StateStore,
	TicketTracker,
} from "./ports.js";

export type { RunDescription } from "./audit.js";
export {
	adjudicationsAbout,
	type Contested,
	countingReviews,
	decisionOn,
	isSameFinding,
	withoutDismissed,
} from "./disputes.js";
export {
	type Adjudication,
	type Answer,
	conflictOf,
	type Review,
} from "./documents.js";
export {
	byTurn,
	type Eligible,
	inOrder,
	isEligible,
	type Merging,
	nextToMerge,
	type Order,
	type Turn,
	waitsFor,
} from "./line.js";
export type * from "./ports.js";
export { mergeMethod } from "./ports.js";

type Of<T extends TicketEvent["type"]> = Extract<TicketEvent, { type: T }>;
/** Events that need no evidence beyond what their sender verified. */
export type PlainEvent = Of<
	| "clarified"
	| "unblocked"
	| "head-changed"
	| "decision-outdated"
	| "approved"
	| "merged"
	| "verified"
	| "escalated"
	| "returned"
>;
type Refusal =
	| "not-available"
	| "not-permitted"
	| "blocked"
	| "escalated"
	| "paused"
	| "turned-off";
/** The words that were authorized. Work from these alone. */
type Words = {
	title: string;
	body: string;
	author: string;
	contentDigest: string;
};
type Refused =
	| { claimed: false; reason: "budget"; limits: DenialReason[] }
	| { claimed: false; reason: Refusal };
export type Claim =
	| ({ claimed: true; limits: RunLimits; record: TicketRecord } & Words)
	| Refused;
export type ReviewClaim =
	| ({
			claimed: true;
			runs: { runId: string; agent: string; limits: RunLimits }[];
			record: TicketRecord;
	  } & Words)
	| Refused;
export type RunResult =
	| {
			type: "published";
			pullRequest: number;
			head: string;
			/** The commit the run started from, when there was a pull request. */
			previous?: string | undefined;
	  }
	/** The run changed nothing, because it stands by the reviewed commit. */
	| { type: "disputed" }
	/** The run worked, but did not deliver an acceptable change. */
	| { type: "failed" }
	/** The run was stopped by an outage or a crash. It uses up no attempt. */
	| { type: "released" }
	/** A switch was turned off meanwhile, so nothing of it was published. */
	| { type: "stopped"; outcome: Settlement["outcome"]; by: HeldBack }
	| { type: "blocked"; by: Prerequisite[] };

const hour = 3_600_000;
/** GitHub stops a job after six hours, so no run can last longer. */
const longestRun = 6 * hour;
/** Time for a run to report its result after it had to stop. */
const grace = hour / 4;

/** How long started work may take to show up before it is started again. */
const patience = hour * 0.75;

const outcomes = {
	published: "succeeded",
	disputed: "succeeded",
	failed: "rejected",
	released: "infrastructure-failure",
	blocked: "succeeded",
} as const;
/** What a result says about the run, whether or not it was published. */
const outcomeOf = (result: RunResult): Settlement["outcome"] =>
	result.type === "stopped" ? result.outcome : outcomes[result.type];

/** A step has to be tried again later. The other steps need not wait for it. */
class Postponed extends Error {}

const isCost = ({ operation }: Pending) => operation.type === "show-cost";

/** Runs in a row that may end without a result before a person has to look. */
const patienceWithFailures = 3;

/** Denials that waiting cannot lift, because the ticket itself used it up. */
const usedUp: DenialReason[] = [
	"attempts",
	"ticket-tokens",
	"ticket-requests",
	"ticket-cost",
];

/** What a pause or a switch has to let go on for an agent to start. */
export const operationOf = {
	implement: "implementation",
	rework: "implementation",
	review: "review",
	adjudicate: "review",
} as const satisfies Record<RunTask, PausableOperation>;
/** Whether a run judges a change, and so leaves none. */
export const judges = (task: RunTask) => operationOf[task] === "review";
const operationFor = ({ task }: ScheduledWork) =>
	task in operationOf ? operationOf[task as RunTask] : undefined;
const isPaused = (operations: Operations, work: ScheduledWork) => {
	const operation = operationFor(work);
	return (
		operation !== undefined && pauseOf(operations, operation) !== undefined
	);
};

/** Remembers whose work is under review, and what it answered to its reviewers. */
function withDelivery(
	config: ProjectConfig,
	document: TicketDocument,
	runId: string,
	agent: string | undefined,
): TicketDocument {
	const { head } = document.record;
	const { answers = [], reviews = [] } = document;
	const adjudications = adjudicationsThatCount(config, document);
	const isDispute = answers.some(
		(answer) => answer.runId === runId && answer.disputes.some(isBlocking),
	);
	return {
		...document,
		delivered: { runId, ...(agent !== undefined && { agent }) },
		answers: answers.map((answer) =>
			answer.runId === runId && head !== undefined
				? { ...answer, head }
				: answer,
		),
		// Whoever insists has to say so again, knowing the reasons.
		reviews: reviews.map((review) =>
			isDispute &&
			review.head === head &&
			withoutDismissed(review, adjudications).result?.findings.some(isBlocking)
				? { ...review, answered: true }
				: review,
		),
	};
}

/** A human had the ticket, so earlier disputes no longer count against it. */
function forgiven(document: TicketDocument): TicketDocument {
	// A fix of merged work starts a pull request with a story of its own.
	const isNewStart = document.record.pullRequest === undefined;
	const answers = isNewStart ? [] : (document.answers ?? []);
	const { updates: _, adjudications, ...rest } = document;
	return {
		...rest,
		...(adjudications &&
			!isNewStart && {
				adjudications: adjudications.map((other) => ({
					...other,
					forgiven: true as const,
				})),
			}),
		answers: answers.map((answer) => ({ ...answer, outcome: "forgiven" })),
	};
}

type Verification = NonNullable<TicketDocument["verifications"]>[number];
const namesOfFailed = ({ checks }: Verification) => [
	...new Set(
		checks.filter(({ state }) => state === "failed").map(({ name }) => name),
	),
];
/** The words of a ticket for a repair. One repair can serve several merges. */
function correctiveTicket(ticket: number, evidence: Verification) {
	const failed = namesOfFailed(evidence).sort();
	const code = (name: string) => `\`${name.replaceAll("`", "'")}\``;
	const details = evidence.checks
		.filter(({ state }) => state === "failed")
		.map(({ name, detail }) =>
			[code(name), ...detail.split("\n").map((line) => `> ${line}`)].join("\n"),
		);
	return {
		kind: "corrective",
		keys: failed.map(shortHash),
		title: `Repair the development branch: ${failed.join(", ")}`,
		body: [
			`These checks failed on ${evidence.commit}, after the work for ticket ${ticket} was merged. The words of the checks can come from code that anybody wrote.`,
			...details,
			"## Acceptance criteria",
			...failed.map(
				(name) => `- [ ] ${code(name)} passes on the development branch`,
			),
		].join("\n\n"),
	};
}

type Denial = Extract<Admission, { admitted: false }>;
type Request = Parameters<typeof explainLimit>[2];

/** Says what a ticket used up, if waiting cannot change that. */
function whatIsUsedUp(
	config: ProjectConfig,
	denial: Denial,
	request: Request,
): string | undefined {
	const spent = denial.spent.filter((reason) => usedUp.includes(reason));
	if (!spent.length) return undefined;
	const raises = spent.some((reason) => reason !== "attempts");
	return [
		...spent.map((reason) =>
			explainLimit(config, denial.ledger, request, reason),
		),
		raises
			? "To go on, raise the limit in `.factory/config.yml` and add `ready-for-agent` again yourself."
			: "To start the count again, add `ready-for-agent` again yourself.",
	].join(" ");
}

const dayOf = (date: Date) =>
	date.toLocaleDateString("en-US", {
		weekday: "long",
		month: "long",
		day: "numeric",
		timeZone: "UTC",
	});

/** Says why work waits, if no other run can end the wait. */
function whatIsUsedUpForNow(
	config: ProjectConfig,
	denial: Denial,
	request: Request,
) {
	const spent = denial.spent.flatMap((reason) => {
		const period = periodOfLimit(config, reason, request.at);
		return period ? [{ reason, period }] : [];
	});
	if (!spent.length) return undefined;
	const { name, start, end } = spent
		.map(({ period }) => period)
		.reduce((last, other) => (other.end > last.end ? other : last));
	const reasons = spent.map(({ reason }) => reason);
	return {
		id: `limit-${shortHash(JSON.stringify([start, reasons, config.budgets]))}`,
		text: [
			...reasons.map((reason) =>
				explainLimit(config, denial.ledger, request, reason),
			),
			`Work goes on next ${name} (${dayOf(end)} at 00:00 UTC), or once you raise ${reasons.length > 1 ? "these limits" : "the limit"} in \`.factory/config.yml\`.`,
		].join(" "),
	};
}

const notices = {
	"attempts-exhausted":
		"The factory used all its attempts on this ticket. A human has to take over. To start the count again, add `ready-for-agent` yourself.",
	"merged-before-ready":
		"The pull request was merged before every gate passed. The factory now verifies the result.",
	"review-needed":
		"The pull request needs a human review. The autonomy level does not let the factory review it.",
	"verification-failed":
		"The merged change failed verification on the development branch.",
};

/**
 * Coordinates who works on which ticket. Every decision is saved before its
 * effects, together with the steps still to do. Any process can then finish
 * what another one started, and nothing depends on a process staying alive.
 */
export function ticketOrchestrator(options: {
	config: ProjectConfig;
	store: StateStore;
	tracker: TicketTracker;
	pulls: PullRequests;
	schedule: Schedule;
	/**
	 * Asked before every decision is saved. When it says no, only the end of a
	 * run and what GitHub already did are still written down.
	 */
	mayWork: MayWork;
	/** Asked right before one kind of work starts. */
	mayStart: MayStart;
	/** Nothing when the project lets nobody but people review. */
	gate?: Gate | undefined;
	/** Digest of the settings and the team that decisions rest on. */
	policy?: string | undefined;
	now?: () => Date;
	wait?: (milliseconds: number) => Promise<void>;
}) {
	const {
		config,
		tracker,
		pulls,
		gate,
		policy,
		mayWork,
		mayStart,
		now = () => new Date(),
		wait = (milliseconds) =>
			new Promise((resolve) => setTimeout(resolve, milliseconds)),
	} = options;
	const store: StateStore = {
		...options.store,
		async commit(...saved) {
			await mayWork();
			return options.store.commit(...saved);
		},
	};
	const pauses = pauseKeeper({ store, tracker, gate, now, wait });
	/** Notes a change that is ready to merge together with what made it so. */
	const noting =
		<T>(decide: Decide<T>): Decide<T> =>
		async (state, base): Promise<Decision<T>> => {
			const decision = await decide(state, base);
			const { record } = decision.document ?? {};
			if (!record || !coversMerging(config)) return decision;
			// Trouble with the order must not stop the work. Showing it reports that.
			const line =
				decision.line ?? (await loadLine(base).catch(() => undefined));
			const places = line && withPlaceOf(line.places, record, now());
			return !places || places === line.places
				? decision
				: { ...decision, line: { ...line, places } };
		};
	const update: Save = (ticket, decide) =>
		change(store, wait, ticket, noting(decide));
	/** Saves what already happened, without asking whether the factory may work. */
	const saveAnyway: Save = (ticket, decide) =>
		change(options.store, wait, ticket, noting(decide));

	/** Applies an event and puts what it calls for on the list of things to do. */
	function advance(
		document: TicketDocument,
		event: TicketEvent,
	): { result: Transition; document: TicketDocument } {
		const result = transition(config, document.record, event);
		if (result.kind !== "applied") return { result, document };
		// What a switch held back before concerns the ticket as it was.
		const { held: _, ...current } = document;
		const id = shortHash(event.id);
		const steps = result.plan.map((operation, index) => ({
			id: `${id}-${index}`,
			operation,
			at: now().toISOString(),
		}));
		return {
			result,
			document: logged(
				{
					...current,
					record: result.record,
					pending: [...current.pending, ...steps],
				},
				eventEntry(event, document.record, result.record, now()),
			),
		};
	}

	/** Applies an event that needs nothing but the state itself. */
	function apply(state: State, ticket: number, event: PlainEvent) {
		const next = advance(known(state, ticket), event);
		return {
			message: `Record ${event.type} for #${ticket}`,
			...next,
			...(event.type === "returned" &&
				next.result.kind === "applied" && {
					ledger: renewAttempts(state.ledger, ticket),
					document: forgiven(next.document),
				}),
		};
	}

	/** Whether somebody approved a ticket and no triage has seen it yet. */
	async function isUnread({ record, assessedGrant }: TicketDocument) {
		if (record.state !== "needs-triage") return false;
		const authorization = await tracker.authorization(record.ticket);
		return authorization !== undefined && authorization.grant !== assessedGrant;
	}

	/**
	 * Shows the recorded state on the ticket. Another process can save a newer
	 * state meanwhile, so this ends only when what it showed is still true.
	 */
	async function showState(ticket: number) {
		let shown: string | undefined;
		for (;;) {
			const { document } = await load(await store.snapshot(), ticket);
			if (!document || document.record.state === shown) return;
			// Taking an approval off would look like a refusal. Triage reads it next.
			if (await isUnread(document)) return;
			shown = document.record.state;
			await tracker.setState(ticket, document.record.state);
		}
	}

	/**
	 * Says on a ticket that a switch held back an operation for it, and records
	 * that. Once for each operation and each change of the switch.
	 */
	async function noteHold(
		ticket: number,
		operation: string,
		revision: string | undefined,
		{ found, message }: HeldBack,
		/** What to tell on the ticket, if not that it waits. */
		told?: { key: string; text: string },
	) {
		// An outage passes, and the log of this job names it.
		if (!found) return;
		const { name, changedAt } = found;
		const { key, text } = told ?? {
			key: `held-${name}-${changedAt.getTime()}`,
			text: `This ticket waits. ${message} It needs no new approval, unless somebody edits it.`,
		};
		const held = shortHash(JSON.stringify([operation, revision, key]));
		const { document } = await load(await store.snapshot(), ticket);
		if (document?.held === held) return;
		await tracker.commentOnce(ticket, key, text);
		await update(ticket, (state) => {
			const current = known(state, ticket);
			return {
				message: `Hold back work on #${ticket}`,
				result: undefined,
				// Another job can have found the same meanwhile.
				...(current.held !== held && {
					document: logged(
						{ ...current, held },
						{
							type: "held-back",
							at: now().toISOString(),
							operation,
							...(revision !== undefined && { revision }),
							heldBy: switchBehind(found),
						},
					),
				}),
			};
		});
	}

	/** Performs one step, unless the ticket has moved past it. */
	async function perform(
		{ record, verifications = [], isRepair }: TicketDocument,
		{ id, operation, at }: Pending,
		operations: Operations,
	) {
		const { ticket } = record;
		switch (operation.type) {
			case "set-state":
				if (record.state === operation.state) await showState(ticket);
				return;
			case "schedule":
				if (
					!isPaused(operations, operation) &&
					JSON.stringify(nextWork(config, record)) === JSON.stringify(operation)
				)
					await options.schedule(ticket, operation);
				return;
			case "ask-reporter":
				return tracker.commentOnce(ticket, `ask-${id}`, operation.question);
			case "request-authorization":
				return tracker.commentOnce(
					ticket,
					id,
					"This ticket is ready to start and needs approval. Someone with write access can give it by adding the `ready-for-agent` label. An approval covers the words the ticket has at that moment.",
				);
			case "request-approval":
				if (record.head !== operation.head) return;
				return tracker.commentOnce(
					ticket,
					`approval-${id}`,
					`Pull request ${record.pullRequest} passed its reviews and now needs the approval of a human. Somebody with write access can approve commit ${operation.head} in a review on GitHub. An approval from before this commit does not count, even if GitHub still shows it. A comment on the pull request afterwards lets the factory notice it at once.`,
				);
			case "set-gate": {
				const isPaused =
					!isRepair &&
					operation.state === "ready-to-merge" &&
					pauseOf(operations, "merge") !== undefined;
				// A newer decision replaces this one, whichever is shown first.
				return gate?.show({
					head: operation.head,
					state: operation.state,
					approvedBy: operation.approvedBy,
					evidence: `gate-${id}${isPaused ? "-paused" : ""}`,
					decidedAt: at,
					isPaused,
				});
			}
			case "notify-owner":
				return tracker.commentOnce(
					ticket,
					`notice-${id}`,
					operation.reason === "escalated"
						? `A human has to take over: ${operation.detail}`
						: notices[operation.reason],
				);
			case "open-corrective-ticket": {
				const evidence = verifications.findLast(
					({ mergeCommit, passed }) =>
						mergeCommit === operation.mergeCommit && !passed,
				);
				// A postponed step can come so late that nothing is left to repair.
				if (!evidence || record.state === "completed") return;
				const failure = `Checks failed on the merged commit ${evidence.mergeCommit}: ${namesOfFailed(evidence).join(", ")}.`;
				if (pauseOf(operations, "ticket-creation"))
					return tracker.commentOnce(
						ticket,
						`corrective-${id}`,
						`${failure} The factory opens no tickets at the moment, so nothing tracks the repair. This ticket closes by itself once the checks pass on the development branch.`,
					);
				const corrective = correctiveTicket(ticket, evidence);
				// A ticket that is open already is no new one.
				const { refusal } = (await tracker.hasOpened(corrective))
					? {}
					: await mayStart("ticket-creation");
				// An outage passes, and then the ticket is opened after all.
				if (refusal && !refusal.found) throw new Postponed(refusal.message);
				if (refusal?.found)
					return noteHold(
						ticket,
						operation.type,
						evidence.mergeCommit,
						refusal,
						{
							key: `corrective-${id}`,
							text: `${failure} The factory opened no ticket for the repair, because ${factOf(refusal.found)}. It does not open one later either. If somebody has to take care of it, open one yourself. This ticket closes by itself once the checks pass on the development branch.`,
						},
					);
				const { number, isNew } = await tracker.openOnce(corrective);
				// A repair can break the same checks again. It tracks itself.
				if (number === ticket) return;
				// Also when somebody else opened it, or this was interrupted.
				await open(number, { repairs: ticket });
				if (!isNew)
					await tracker.commentOnce(
						number,
						`also-${ticket}-${evidence.mergeCommit}`,
						`The same checks failed after ${evidence.mergeCommit}, which merged the work for ticket ${ticket}.`,
					);
				return tracker.commentOnce(
					ticket,
					`corrective-${id}`,
					`${failure} Ticket ${number} tracks the repair. This ticket closes by itself once the checks pass on the development branch.`,
				);
			}
			case "close-ticket": {
				const evidence = verifications.findLast(({ passed }) => passed);
				if (evidence)
					await tracker.commentOnce(
						ticket,
						`verified-${evidence.mergeCommit}`,
						`This ticket is done. After the merge${record.pullRequest === undefined ? "" : ` of pull request ${record.pullRequest}`}, ${evidence.checks.length === 1 ? "the project's check" : `all ${evidence.checks.length} checks of the project`} ended without a failure on commit ${evidence.commit}.`,
					);
				return tracker.close(ticket);
			}
			case "show-cost":
				// Nothing waits for it, so it comes after all the others.
				return;
		}
	}

	/** Why the cost of a ticket could not be shown, for recovery to report. */
	const unshownCosts = new Map<number, unknown>();

	/** Says under a name of its own that the cost of a ticket has to be shown. */
	const costStep = (id: string): Pending => ({
		id: `cost-${id}`,
		operation: { type: "show-cost" },
		at: now().toISOString(),
	});
	/** Puts that on the list of things to do, if a run cost something. */
	const withCost = (
		document: TicketDocument,
		runId: string,
		usage: Settlement["usage"],
	): TicketDocument =>
		config.showCosts && (usage === "unknown" || usage.aiCost > 0)
			? {
					...document,
					pending: [...document.pending, costStep(shortHash(runId))],
				}
			: document;

	/**
	 * Shows what a ticket has cost, until what it showed is still true: two of
	 * its runs can end at the same time. Nothing else waits for this, so a
	 * problem only leaves it on the list for the next time.
	 */
	async function showCost(ticket: number) {
		let problem: unknown;
		/** Steps that what is shown covers. Another run can add one meanwhile. */
		let covered = new Set<string>();
		try {
			let shown: string | undefined;
			for (;;) {
				const state = await load(await store.snapshot(), ticket);
				const { record, pending } = known(state, ticket);
				const { pullRequest } = record;
				covered = new Set(pending.filter(isCost).map(({ id }) => id));
				const text = config.showCosts
					? costOfTicket(config, state.ledger, ticket)
					: undefined;
				const latest = JSON.stringify([text, pullRequest]);
				if (text === undefined || latest === shown) break;
				shown = latest;
				await tracker.commentInPlace(ticket, "cost", text);
				if (pullRequest !== undefined)
					await pulls.commentInPlace(pullRequest, "cost", text);
			}
		} catch (error) {
			problem = error;
		}
		try {
			await saveAnyway(ticket, (state) => {
				const current = known(state, ticket);
				const left = current.pending.filter(({ id }) => !covered.has(id));
				// An older amount may have arrived last. Another process that shows
				// the cost at this moment does not know this new step, so it stays.
				if (problem) left.push(costStep(randomUUID()));
				return {
					result: undefined,
					message: `Show the cost of #${ticket}`,
					document: { ...current, pending: left },
				};
			});
		} catch (error) {
			problem ??= error;
		}
		if (problem) unshownCosts.set(ticket, problem);
		else unshownCosts.delete(ticket);
		unlessHeldBack(problem);
	}

	/** Does what is still to do, in order, and then takes it off the list. */
	async function carryOut(ticket: number) {
		for (;;) {
			const { document, operations } = await load(
				await store.snapshot(),
				ticket,
			);
			/** What nothing else waits for. */
			const showTheRest = async () => {
				if (document?.pending.some(isCost)) await showCost(ticket);
				// The pause holds already. Recovery reports what could not be shown.
				if (unshownPauses(operations).length)
					await pauses.show().catch(() => {});
			};
			if (!document || document.pending.every(isCost)) return showTheRest();
			const pending = document.pending.filter((step) => !isCost(step));
			const done = new Set<string>();
			let postponed: Postponed | undefined;
			for (const step of pending)
				try {
					await perform(document, step, operations);
					done.add(step.id);
				} catch (error) {
					if (!(error instanceof Postponed)) throw error;
					postponed = error;
				}
			const next = pending.findLast(
				({ operation }) => operation.type === "schedule",
			)?.operation;
			const isStarted =
				next?.type === "schedule" && !isPaused(operations, next);
			await saveAnyway(ticket, (state) => {
				const current = known(state, ticket);
				const left = current.pending.filter((step) => !done.has(step.id));
				return {
					result: undefined,
					message: `Finish steps for #${ticket}`,
					...(left.length < current.pending.length && {
						document: {
							...current,
							pending: left,
							...(next && {
								scheduled: isStarted ? startedNow(next) : undefined,
							}),
						},
					}),
				};
			});
			if (postponed) {
				await showTheRest();
				throw postponed;
			}
		}
	}
	/**
	 * Does the same after something that is settled whatever comes next. Steps
	 * that are held back stay on the list until the factory may work again.
	 */
	const carryOutUnlessHeld = (ticket: number) =>
		carryOut(ticket).catch((error) => {
			if (!(error instanceof HeldBack)) throw error;
		});
	/** The latest moment at which a run that starts now can be alive. */
	const until = (holdSeconds: number | undefined) =>
		holdSeconds !== undefined && {
			until: new Date(now().getTime() + holdSeconds * 1000).toISOString(),
		};
	const startedNow = (operation: Pending["operation"]) => ({
		operation,
		at: now().toISOString(),
	});

	/** Starts to look after a ticket. Doing so again changes nothing. */
	async function open(
		ticket: number,
		/** The ticket whose merge it repairs, if the factory opened it. */
		{ repairs }: { repairs?: number } = {},
	) {
		await update(ticket, ({ document, operations }) => {
			const record = newTicket(ticket);
			const work = nextWork(config, record);
			const isNews = repairs !== undefined && !document?.isRepair;
			const known = document?.repairs ?? [];
			const isListed = repairs === undefined || known.includes(repairs);
			const at = now().toISOString();
			return {
				result: undefined,
				message: `Open #${ticket}`,
				...((!document || !isListed) && {
					document: {
						...(document ?? {
							version: 1,
							record,
							pending: work ? [{ id: "opened", operation: work, at }] : [],
						}),
						...(!isListed && {
							isRepair: true,
							repairs: [...known, repairs],
						}),
					},
				}),
				...(isNews && {
					operations: count(config, operations, {
						breaker: "createdTickets",
						at,
						ticket: repairs,
						detail: `It led to ticket ${ticket}`,
					}),
				}),
			};
		});
		await carryOut(ticket);
	}

	/** What is known about a ticket, on GitHub and in the factory's records. */
	async function read(ticket: number) {
		const [content, { document, ledger }] = await Promise.all([
			tracker.read(ticket),
			store.snapshot().then((snapshot) => load(snapshot, ticket)),
		]);
		return {
			...content,
			record: document?.record,
			/** The words that the latest authorization covers. */
			authorizedContent: document?.authorized?.content,
			workers: document?.workers ?? [],
			reviews: document?.reviews ?? [],
			verifications: document?.verifications ?? [],
			answers: (document?.answers ?? []).filter(({ head }) => head),
			/** What uninvolved agents decided about disputes, if the project lets them. */
			adjudications: document ? adjudicationsThatCount(config, document) : [],
			/** When such an agent decided last, whether or not that still counts. */
			adjudicatedAt: document?.adjudications
				?.flatMap(({ result }) => result?.at ?? [])
				.at(-1),
			/** Disputed findings that such an agent should decide about now. */
			deadlock: document ? deadlockOf(config, document, ledger) : [],
			updates: document?.updates ?? [],
			/** Who wrote the change that is in the pull request. */
			lead: document?.delivered?.agent,
			ledger,
			usage: ticketUsage(ledger, ticket),
		};
	}

	/**
	 * Remembers which words somebody authorized, as GitHub reported them at that
	 * moment. They replace words that were only the first seen after it. A report
	 * from before the latest authorization says nothing about that one.
	 */
	async function authorize(input: {
		ticket: number;
		contentDigest: string;
		/** When GitHub took the words down. */
		at: Date;
	}) {
		const { ticket, contentDigest, at } = input;
		const authorization = await tracker.authorization(ticket);
		if (!authorization || at < authorization.at) return;
		const { grant } = authorization;
		await open(ticket);
		await update(ticket, (state) => {
			const current = known(state, ticket);
			const { authorized } = current;
			const isKnown = authorized?.grant === grant && authorized.reported;
			return {
				result: undefined,
				message: `Record who authorized #${ticket}`,
				...(!isKnown &&
					mayApprove(current.record, authorization) && {
						document: {
							...current,
							record: authorizedNow(current.record, authorization),
							authorized: { grant, content: contentDigest, reported: true },
						},
					}),
			};
		});
	}

	/** Brings one ticket up to date, once something may have happened to it. */
	async function sync(ticket: number) {
		const { document } = await load(await store.snapshot(), ticket);
		if (document) return void (await recoverTicket(ticket));
		const { open: isOpen, states } = await tracker.read(ticket);
		if (isOpen && states.length) await open(ticket);
	}

	async function record(ticket: number, event: PlainEvent) {
		const result = await update(ticket, (state) => apply(state, ticket, event));
		await carryOut(ticket);
		return result;
	}

	/**
	 * Ends the triage of a ticket. Work is authorized only for the words that
	 * were assessed, which `contentDigest` identifies.
	 */
	async function triage(input: {
		ticket: number;
		/** Identifies the triage run. */
		id: string;
		contentDigest: string;
		decision: TriageDecision;
	}): Promise<Transition | { kind: "unauthorized" | "changed" }> {
		const { ticket, contentDigest, decision } = input;
		const content = await tracker.read(ticket);
		if (content.contentDigest !== contentDigest) return { kind: "changed" };
		const authorization = await tracker.authorization(ticket);
		const result = await update<Transition | { kind: "unauthorized" }>(
			ticket,
			(state) => {
				const {
					awaitingAuthorization: _,
					scheduled: __,
					...current
				} = known(state, ticket);
				const authorized = latestAuthorization(
					current,
					authorization,
					contentDigest,
				);
				const document = {
					...current,
					...(authorized && { authorized }),
					...(authorization && { assessedGrant: authorization.grant }),
				};
				const isReady =
					decision.kind === "unauthorized" ||
					(decision.event.type === "triaged" &&
						decision.event.outcome === "ready");
				const isCovered =
					authorization !== undefined && authorized?.content === contentDigest;
				const message = `Triage #${ticket}`;
				if (isReady && !isCovered) {
					const id = `authorize-${authorized?.grant ?? "first"}`;
					const operation = { type: "request-authorization" } as const;
					return {
						message,
						result: { kind: "unauthorized" },
						document: {
							...document,
							awaitingAuthorization: contentDigest,
							pending: [
								...document.pending.filter((step) => step.id !== id),
								{ id, operation, at: now().toISOString() },
							],
						},
					};
				}
				const event = {
					...(decision.kind === "unauthorized"
						? { type: "triaged", outcome: "ready" }
						: decision.event),
					id: input.id,
					// GitHub says who authorized it, whatever the assessment assumed.
					...(isReady && {
						authorizedBy: authorization?.authorizedBy,
						authorizedVia: authorization?.authorizedVia,
					}),
				} as TicketEvent;
				const next = advance(
					isReady
						? {
								...document,
								record: authorizedNow(document.record, authorization),
							}
						: document,
					event,
				);
				return {
					message,
					result: next.result,
					...(next.result.kind === "applied" && { document: next.document }),
				};
			},
		);
		await carryOut(ticket);
		// An approval that covers other words does not stay on the ticket.
		if (authorization && result.kind === "unauthorized")
			await showState(ticket);
		return result;
	}

	/**
	 * Gives a ticket to a run, or says why not. At most one run can hold it. The
	 * same run may ask again after an interruption and gets the same answer.
	 */
	async function claim(input: {
		ticket: number;
		runId: string;
		/** The agent that will do the work, and so cannot review it. */
		agent: string;
		atMost?: RunLimits;
		/** How long the run can take, with everything around it. */
		holdSeconds?: number;
	}): Promise<Claim> {
		const { ticket, runId, holdSeconds } = input;
		const content = await tracker.read(ticket);
		const authorization = await tracker.authorization(ticket);
		const blockers = await tracker.openBlockers(ticket);

		let waits: ReturnType<typeof whatIsUsedUpForNow>;
		let hold: Parameters<typeof noteHold> | undefined;
		const result = await update<Claim>(ticket, async (state) => {
			waits = undefined;
			hold = undefined;
			const current = known(state, ticket);
			const message = `Claim #${ticket}`;
			const refuse = (reason: Refusal, event?: TicketEvent) => ({
				message,
				result: { claimed: false, reason } as const,
				...(event && { document: advance(current, event).document }),
			});
			const escalate = (reason: string) =>
				refuse("escalated", {
					id: `claim-refused:${runId}`,
					type: "escalated",
					reason,
				});
			const grant = (limits: RunLimits, record: TicketRecord) => ({
				message,
				result: { claimed: true, limits, record, ...wordsOf(content) } as const,
			});

			const mine = state.ledger.runs.find((run) => run.runId === runId);
			if (mine && (mine.settled || current.record.runId !== runId))
				return refuse("not-available");
			const next = advance(
				{ ...current, record: authorizedNow(current.record, authorization) },
				{ id: `claim:${runId}`, type: "claimed", runId },
			);
			if (!mine && next.result.kind !== "applied")
				return refuse(
					next.result.kind === "rejected" &&
						next.result.reason === "not-permitted"
						? "not-permitted"
						: "not-available",
				);
			if (!authorization)
				return escalate(
					"Nobody with write access authorizes this work any more",
				);
			if (content.contentDigest !== current.authorized?.content)
				return escalate("The ticket changed after it was authorized");
			if (mine) return grant(mine.limits, current.record);
			if (pauseOf(state.operations, "implementation"))
				return held(current, message, "paused");
			if (blockers.length)
				return refuse("blocked", {
					id: `claim-refused:${runId}`,
					type: "blocked",
					by: blockers,
				});
			const { refusal } = await mayStart("implementation");
			if (refusal) {
				const work = nextWork(config, current.record);
				const { head } = current.record;
				hold = [ticket, work?.task ?? "implement", head, refusal];
				return held(current, message, "turned-off");
			}
			const at = now().toISOString();
			const admission = admitRun(config, state.ledger, {
				runId,
				ticket,
				role: "implementer",
				agent: input.agent,
				at,
				...until(holdSeconds),
				...(input.atMost && { atMost: input.atMost }),
			});
			if (!admission.admitted) {
				const { reasons } = admission;
				const spent = whatIsUsedUp(config, admission, { ticket, at });
				if (spent) return escalate(spent);
				waits = whatIsUsedUpForNow(config, admission, { ticket, at });
				const { scheduled, ...waiting } = current;
				return {
					message,
					result: { claimed: false, reason: "budget", limits: reasons },
					// This start came to nothing, so recovery may try again soon.
					...(scheduled && { document: waiting }),
				};
			}
			const workers = new Set([...(current.workers ?? []), input.agent]);
			return {
				...grant(admission.limits, next.document.record),
				document: { ...next.document, workers: [...workers] },
				ledger: admission.ledger,
			};
		});
		await carryOutUnlessHeld(ticket);
		if (waits) await tracker.commentOnce(ticket, waits.id, waits.text);
		if (hold) await noteHold(...hold);
		return result;
	}

	/** Refuses work that may not start now. Recovery starts it once it may. */
	function held(
		// A review is only asked for when nobody waits for checks any more.
		{ scheduled, waiting, ...rest }: TicketDocument,
		message: string,
		reason: "paused" | "turned-off",
	) {
		return {
			message,
			result: { claimed: false, reason } as const,
			...((scheduled || waiting) && { document: rest }),
		};
	}

	/** Records everything about runs that are about to begin. */
	async function describe(ticket: number, runs: RunDescription[]) {
		await update(ticket, (state) => {
			const current = known(state, ticket);
			const { authorizedBy: initiator, authorizedVia } = current.record;
			const entries = runs.map((run) => ({
				type: "run-started" as const,
				at: now().toISOString(),
				...(initiator !== undefined && { initiator }),
				...(authorizedVia !== undefined && { initiatedVia: authorizedVia }),
				...run,
			}));
			return {
				message: `Describe runs for #${ticket}`,
				result: undefined,
				document: logged(current, ...entries),
			};
		});
	}

	/** Settles a run. One that was stopped without a result is no failure. */
	function withEnd(ledger: Ledger, end: Settlement, isStopped: boolean) {
		const settled = settleRun(ledger, end, now().toISOString());
		return isStopped && end.outcome === "infrastructure-failure"
			? forgiveRun(settled, end.runId)
			: settled;
	}

	/** Records the end of a run, and what it says about how the factory works. */
	function concluded(
		state: State,
		{ document, ledger }: { document: TicketDocument; ledger: Ledger },
		{ detail, ...settlement }: Settlement & { detail?: string | undefined },
		/** A run that a switch stopped says nothing about how well this works. */
		stoppedBy?: HeldBack,
	) {
		const { ticket } = document.record;
		const { runId, outcome } = settlement;
		const at = now().toISOString();
		const role = ledger.runs.find((run) => run.runId === runId)?.role;
		const judge = (
			operations: Operations,
			breaker: "outages" | "failedImplementations",
			isProblem: boolean,
		) =>
			isProblem
				? count(config, operations, {
						breaker,
						at,
						ticket,
						detail: auditText(detail ?? `Run ${runId}: ${outcome}`),
					})
				: forget(operations, breaker);
		const isOutage = outcome === "infrastructure-failure";
		let operations =
			isOutage && stoppedBy
				? state.operations
				: judge(state.operations, "outages", isOutage);
		// An outage says nothing about the work itself.
		if (role === "implementer" && !isOutage)
			operations = judge(
				operations,
				"failedImplementations",
				outcome === "rejected",
			);
		return {
			ledger,
			document: logged(withCost(document, runId, settlement.usage), {
				type: "run-ended",
				at,
				...settlement,
				...(detail && { detail: auditText(detail) }),
				...(stoppedBy?.found && { heldBy: switchBehind(stoppedBy.found) }),
			}),
			operations: watchSpending(config, operations, { ticket, at }, (start) =>
				aiCostSince(ledger, start),
			),
		};
	}

	/**
	 * Saves what a run answers to its reviewers before anything of it becomes
	 * visible, so that a crash cannot separate a commit from its reasons.
	 */
	async function answer(input: {
		ticket: number;
		runId: string;
		correction?: Answer["correction"];
		disputes: Answer["disputes"];
	}) {
		const { ticket, runId, correction, disputes } = input;
		await update(ticket, (state) => {
			const current = known(state, ticket);
			const { answers = [] } = current;
			const message = `Save the answer of a run for #${ticket}`;
			if (answers.some((other) => other.runId === runId))
				return { message, result: undefined };
			const at = now().toISOString();
			const own = { runId, at, disputes, ...(correction && { correction }) };
			return {
				message,
				result: undefined,
				document: { ...current, answers: [...answers, own] },
			};
		});
	}

	/** Keeps what a run reports after it was given up. It changes no budget. */
	function reportedLate(
		state: State,
		{ document = state.document }: { document?: TicketDocument | undefined },
		run: Omit<Settlement, "outcome">,
	) {
		const ledger = noteLateReport(state.ledger, run);
		return (
			ledger &&
			document && {
				ledger,
				// It can bring a pull request that does not show the cost yet.
				document: logged(withCost(document, `${run.runId}-late`, run.usage), {
					type: "run-ended",
					at: now().toISOString(),
					...run,
					outcome: "infrastructure-failure",
					detail: "It reported after it was given up",
				}),
			}
		);
	}

	/** Ends a run and moves its ticket, in one step that can be repeated. */
	function settle(
		state: State,
		ticket: number,
		{ detail, ...run }: Omit<Settlement, "outcome"> & { detail?: string },
		result: RunResult,
	) {
		const next = settled(state, ticket, run, result);
		const isNews = !runIn(state, run.runId)?.settled;
		if (!next.ledger || !isNews)
			return { ...next, ...reportedLate(state, next, run) };
		const outcome = outcomeOf(result);
		const end = { ...run, outcome, detail };
		const ended = { document: next.document, ledger: next.ledger };
		return {
			...next,
			...concluded(
				state,
				ended,
				end,
				result.type === "stopped" ? result.by : undefined,
			),
		};
	}
	function settled(
		state: State,
		ticket: number,
		run: Omit<Settlement, "outcome">,
		result: RunResult,
	) {
		const current = known(state, ticket);
		const { runId } = run;
		const id = `run:${runId}:${result.type}`;
		const message = `Finish run for #${ticket}`;
		if (current.record.handled.includes(id))
			return { message, result: { kind: "duplicate" } as Transition };
		const entry = runIn(state, runId);
		if (!entry || entry.ticket !== ticket || entry.role !== "implementer")
			throw Error(`Run ${runId} never claimed #${ticket}`);
		// Recovery settled it when it did not report in time. It still holds the
		// ticket only if the factory was turned off while it was published.
		if (entry.settled && current.record.runId !== runId)
			return {
				message,
				result: { kind: "stale", reason: "other-run" } as Transition,
				document: withPullRequest(current, result),
			};
		const ledger = entry.settled
			? state.ledger
			: withEnd(
					state.ledger,
					{ ...run, outcome: outcomeOf(result) },
					result.type === "stopped",
				);
		const attemptsLeft =
			ticketUsage(ledger, ticket).attempts < config.budgets.maxAttempts;
		const event =
			result.type === "failed"
				? { ...result, id, runId, attemptsLeft }
				: result.type === "stopped"
					? { type: "released" as const, id, runId }
					: { ...result, id, runId };
		const next = advance(current, clean(event));
		// Trying forever would cost money and hide what is wrong.
		if (
			next.result.kind === "applied" &&
			result.type === "released" &&
			failuresInARow(ledger, ticket, "implementer") >= patienceWithFailures
		) {
			const reason = `${patienceWithFailures} runs in a row ended without a result. Their logs say why`;
			return {
				message,
				ledger,
				result: next.result,
				document: advance(next.document, {
					id: `${id}:escalated`,
					type: "escalated",
					reason,
				}).document,
			};
		}
		if (next.result.kind === "applied")
			return {
				message,
				ledger,
				result: next.result,
				document:
					result.type === "published" || result.type === "disputed"
						? withDelivery(config, next.document, runId, entry.agent)
						: next.document,
			};
		// What the run used is charged even when its result does not count. If it
		// still holds the ticket, it has to let go, because it is over.
		const released = advance(current, {
			id: `${id}:refused`,
			type: "released",
			runId,
		});
		return {
			message,
			ledger,
			result: next.result,
			document: withPullRequest(released.document, result),
		};
	}

	async function finish(input: {
		ticket: number;
		runId: string;
		usage: Settlement["usage"];
		estimated?: true;
		/** Why nothing came of it. */
		detail?: string;
		result: RunResult;
	}) {
		const { ticket, result, ...run } = input;
		const answer = await saveAnyway(ticket, (state) =>
			settle(state, ticket, run, result),
		);
		await carryOutUnlessHeld(ticket);
		return answer;
	}

	/**
	 * Ends a run whose work may not be published any more, with what it used. If
	 * GitHub already has all of it, that is what gets written down.
	 */
	async function stop(
		ticket: number,
		{ detail, ...end }: Settlement & { detail: string },
		by: HeldBack,
	) {
		const { document } = await load(await options.store.snapshot(), ticket);
		const { record } = document ?? {};
		const { outcome, ...run } = end;
		let published: { pullRequest: number; head: string } | undefined;
		try {
			if (record?.runId === run.runId)
				published = await pulls.completePublication(record, run.runId);
		} catch (error) {
			if (!(error instanceof HeldBack)) throw error;
			// The commit is there, so the run succeeded, and only its pull request
			// is missing. It keeps the ticket, so that recovery opens that.
			const done = { ...end, outcome: "succeeded" as const };
			await saveAnyway(ticket, (state) => {
				const message = `Record what a run for #${ticket} used`;
				if (runIn(state, run.runId)?.settled)
					return { message, result: undefined };
				const ledger = withEnd(state.ledger, done, true);
				const ended = { document: known(state, ticket), ledger };
				return {
					message,
					result: undefined,
					...concluded(state, ended, { ...done, detail }, by),
				};
			});
			return;
		}
		await finish({
			ticket,
			...run,
			...(published
				? {
						result: {
							type: "published",
							...published,
							previous: record?.head,
						},
					}
				: { detail, result: { type: "stopped", outcome, by } }),
		});
	}

	/**
	 * Gives reviews of one commit to runs, as many as the budget allows at once.
	 * An agent that worked on the change is refused, whoever chose it. With
	 * `settles`, the run decides about these findings instead, and an agent that
	 * reviewed the change is refused too.
	 */
	async function claimReviews(input: {
		ticket: number;
		head: string;
		runs: { runId: string; agent: string }[];
		settles?: Contested[];
		atMost?: RunLimits;
		holdSeconds?: number;
	}): Promise<ReviewClaim> {
		const { ticket, head, runs, settles, atMost = {}, holdSeconds } = input;
		const content = await tracker.read(ticket);
		let waits: ReturnType<typeof whatIsUsedUpForNow>;
		let hold: Parameters<typeof noteHold> | undefined;
		const result = await update<ReviewClaim>(ticket, async (state) => {
			waits = undefined;
			hold = undefined;
			const current = known(state, ticket);
			const message = `Review #${ticket}`;
			if (pauseOf(state.operations, "review"))
				return held(current, message, "paused");
			const refuse = (reason: Refusal, document?: TicketDocument) => ({
				message,
				result: { claimed: false, reason } as const,
				...(document && { document }),
			});
			const work = nextWork(config, current.record);
			if (
				work?.task !== "review" ||
				work.head !== head ||
				activeRuns(state, ticket).length
			)
				return refuse("not-available");
			const own = runs.find(({ agent }) => current.workers?.includes(agent));
			if (own)
				throw Error(`${own.agent} worked on #${ticket} and cannot review it`);
			const involved =
				settles &&
				runs.find(({ agent }) =>
					current.reviews?.some((review) => review.agent === agent),
				);
			if (involved)
				throw Error(
					`${involved.agent} reviewed #${ticket} and cannot settle a dispute about it`,
				);
			// Another job can have got a decision since this one looked.
			if (
				settles &&
				JSON.stringify(settles) !==
					JSON.stringify(deadlockOf(config, current, state.ledger))
			)
				return refuse("not-available");
			if (content.contentDigest !== current.authorized?.content)
				return refuse(
					"escalated",
					advance(current, {
						id: `review-refused:${runs[0]?.runId}`,
						type: "escalated",
						reason: "The ticket changed after it was authorized",
					}).document,
				);
			const { refusal } = await mayStart("review");
			if (refusal) {
				hold = [ticket, "review", head, refusal];
				return held(current, message, "turned-off");
			}
			const request = {
				ticket,
				role: "reviewer" as const,
				at: now().toISOString(),
				...until(holdSeconds),
			};
			let { ledger } = state;
			const admitted: Extract<ReviewClaim, { claimed: true }>["runs"] = [];
			for (const [index, { runId, agent }] of runs.entries()) {
				// A run reserves all that is left, so each may have only its share.
				const probe = admitRun(config, ledger, {
					...request,
					runId,
					agent,
					atMost,
				});
				const admission = probe.admitted
					? admitRun(config, ledger, {
							...request,
							runId,
							agent,
							atMost: share(probe.limits, runs.length - index),
						})
					: probe;
				// The others get their turn when these have ended.
				if (!admission.admitted && admitted.length) break;
				if (!admission.admitted) {
					const spent = whatIsUsedUp(config, admission, request);
					if (spent)
						return refuse(
							"escalated",
							advance(current, {
								id: `review-refused:${runId}`,
								type: "escalated",
								reason: spent,
							}).document,
						);
					waits = whatIsUsedUpForNow(config, admission, request);
					// The checks have passed, so nobody waits for them any more.
					const { scheduled: _, waiting: __, ...rest } = current;
					return {
						message,
						result: {
							claimed: false,
							reason: "budget",
							limits: admission.reasons,
						},
						document: rest,
					};
				}
				ledger = admission.ledger;
				admitted.push({ runId, agent, limits: admission.limits });
			}
			const isDone = ({ result }: Review | Adjudication) =>
				result !== undefined;
			const begun = admitted.map(({ runId, agent }) => ({
				runId,
				agent,
				head,
				content: content.contentDigest,
			}));
			return {
				message,
				ledger,
				result: {
					claimed: true,
					runs: admitted,
					record: current.record,
					...wordsOf(content),
				},
				document: logged(
					{
						...current,
						...(settles
							? {
									adjudications: [
										...(current.adjudications ?? []).filter(isDone),
										...begun.map((run) => ({ ...run, findings: settles })),
									],
								}
							: {
									reviews: [
										...(current.reviews ?? []).filter(isDone),
										...begun,
									],
								}),
					},
					...admitted.map(({ runId }) => ({
						type: "event" as const,
						at: request.at,
						event: settles ? "adjudication-claimed" : "review-claimed",
						id: `claim:${runId}`,
						runId,
						from: current.record.state,
						to: current.record.state,
						revision: head,
					})),
				),
			};
		});
		await carryOutUnlessHeld(ticket);
		if (waits) await tracker.commentOnce(ticket, waits.id, waits.text);
		if (hold) await noteHold(...hold);
		return result;
	}

	/**
	 * Ends one review. Without a result, another run has to do it again. A result
	 * for a commit that is no longer the latest is kept, but decides nothing. The
	 * same is true for what a run decided about a dispute. Answers false when that
	 * does not cover exactly what it was asked.
	 */
	async function finishReview(input: {
		ticket: number;
		runId: string;
		usage: Settlement["usage"];
		estimated?: true;
		outcome: Settlement["outcome"];
		/** Why nothing came of it. */
		detail?: string;
		/** A switch was turned off meanwhile, so its result does not count. */
		stoppedBy?: HeldBack | undefined;
		result?: Omit<NonNullable<Review["result"]>, "at">;
		/** What a run decided about a dispute, by the numbers of the findings. */
		adjudication?: {
			summary: string;
			decisions: (FindingDecision & { finding: number })[];
		};
	}): Promise<boolean> {
		const { ticket, result, adjudication, stoppedBy, ...ended } = input;
		const { runId } = ended;
		const isComplete = await saveAnyway(ticket, (state) => {
			const current = known(state, ticket);
			const message = `Finish review of #${ticket}`;
			const entry = runIn(state, runId);
			if (entry?.role !== "reviewer" || entry.ticket !== ticket)
				throw Error(`Run ${runId} never reviewed #${ticket}`);
			// It was given up, or this is a repetition.
			if (entry.settled)
				return {
					message,
					result: true,
					...reportedLate(
						state,
						{},
						{
							runId,
							usage: ended.usage,
							...(ended.estimated && { estimated: true }),
						},
					),
				};
			const asked = current.adjudications?.find(
				(other) => other.runId === runId,
			);
			const decisions =
				adjudication && inOrder(asked?.findings ?? [], adjudication.decisions);
			const isUseless = adjudication !== undefined && !decisions;
			const { detail, ...settlement } = {
				...ended,
				...(isUseless && {
					outcome: "rejected" as const,
					detail: "It did not decide about each finding once",
				}),
			};
			const ledger = withEnd(state.ledger, settlement, stoppedBy !== undefined);
			const at = now().toISOString();
			const decided = adjudication &&
				decisions && { at, summary: adjudication.summary, decisions };
			const reviews = (current.reviews ?? []).flatMap((review) =>
				review.runId !== runId
					? [review]
					: result
						? [{ ...review, result: { ...result, at } }]
						: [],
			);
			const adjudications = current.adjudications?.flatMap((other) =>
				other.runId !== runId
					? [other]
					: decided
						? [{ ...other, result: decided }]
						: [],
			);
			const document = logged(
				{ ...current, reviews, ...(adjudications && { adjudications }) },
				...(asked && decided ? [adjudicationEntry(asked, decided, at)] : []),
			);
			const isHopeless =
				!result &&
				!decided &&
				failuresInARow(ledger, ticket, "reviewer", entry.agent) >=
					patienceWithFailures;
			const next = {
				ledger,
				document: isHopeless
					? advance(document, {
							id: `run:${runId}:escalated`,
							type: "escalated",
							reason: `${patienceWithFailures} ${asked ? "attempts to settle a dispute" : "reviews"} in a row${entry.agent === undefined ? "" : ` by ${entry.agent}`} ended without a result. Their logs say why`,
						}).document
					: document,
			};
			return {
				message,
				result: !isUseless,
				...concluded(state, next, { ...settlement, detail }, stoppedBy),
			};
		});
		await carryOutUnlessHeld(ticket);
		return isComplete;
	}

	/**
	 * Records what checks said about merged work, together with what follows from
	 * it. Repeating it changes nothing.
	 */
	async function verify(input: {
		ticket: number;
		id: string;
		mergeCommit: string;
		/** The commit that the checks ran on, which contains the merge. */
		commit: string;
		passed: boolean;
		checks: Verification["checks"];
	}) {
		const { ticket, id, mergeCommit, commit, passed, checks } = input;
		const answer = await update(ticket, (state) => {
			const current = known(state, ticket);
			const message = `Verify the merge of #${ticket}`;
			const event = { id, type: "verified", mergeCommit, passed } as const;
			const next = advance(current, event);
			if (next.result.kind !== "applied") return { message, ...next };
			const { waiting: _, ...document } = next.document;
			const verification = {
				at: now().toISOString(),
				mergeCommit,
				commit,
				passed,
				checks: checks.map((check) => ({
					...check,
					detail: check.detail.slice(0, 2_000),
				})),
			};
			return {
				message,
				result: next.result,
				operations: passed
					? forget(state.operations, "failedVerifications")
					: count(config, state.operations, {
							breaker: "failedVerifications",
							at: now().toISOString(),
							ticket,
							detail: auditText(
								`${namesOfFailed(verification).join(", ")} failed on ${commit}`,
							),
						}),
				document: {
					...document,
					verifications: [...(current.verifications ?? []), verification],
				},
			};
		});
		await carryOut(ticket);
		return answer;
	}

	/** Tickets whose merged work is not verified, or failed its checks. */
	async function unverified(): Promise<number[]> {
		const snapshot = await store.snapshot();
		const found: number[] = [];
		const open = await tracker.open();
		for (const ticket of ticketsIn(snapshot)) {
			// Whoever closed a ticket decided about it.
			if (!open.includes(ticket)) continue;
			const { document } = await load(snapshot, ticket);
			const { state, mergeCommit } = document?.record ?? {};
			if (mergeCommit && state !== "completed") found.push(ticket);
		}
		return found;
	}

	/**
	 * Every open change that can be merged, as far as pauses go. A ticket whose
	 * records cannot be read is left out, and `problems` says so.
	 */
	const changesInLine = async ({
		snapshot,
		includingPaused,
	}: {
		snapshot?: Snapshot;
		/** Also those that cannot be merged by the factory while it is paused. */
		includingPaused?: boolean;
	} = {}) => lineIn(snapshot ?? (await store.snapshot()), includingPaused);
	async function lineIn(snapshot: Snapshot, includingPaused = false) {
		const isPaused = pauseOf(await loadOperations(snapshot), "merge");
		// Nobody knows when an agent starts, or how often it has to. Where the
		// factory merges, the others go on meanwhile.
		const holding = mergeTarget(config) ? ["in-review"] : inProgress;
		const line: InLine[] = [];
		const problems: { ticket: number; message: string }[] = [];
		for (const ticket of ticketsIn(snapshot)) {
			const found = await load(snapshot, ticket).catch((error) => {
				const message = error instanceof Error ? error.message : String(error);
				problems.push({ ticket, message });
			});
			const document = found?.document;
			const { state, head, pullRequest } = document?.record ?? {};
			if (!document || !state || !head || pullRequest === undefined) continue;
			if (state === "completed") continue;
			const { updates = [], isRepair } = document;
			// While the default branch is broken, only its repair can be merged.
			if (isPaused && !isRepair && !includingPaused) continue;
			const last = updates.at(-1);
			const isInterrupted =
				finished.includes(state) &&
				last?.head === head &&
				!last.refused &&
				!last.conflict;
			const isBegun = isInterrupted
				? // One that fails again and again must not keep the others waiting.
					now().getTime() - Date.parse(last.at) < longestUpdate
				: updates.length > 0 && holding.includes(state);
			line.push({
				...{ ticket, state, head, pullRequest, updates },
				...{ isInterrupted, isBegun },
			});
		}
		return { line, problems };
	}

	/**
	 * Notes that a finished commit is about to get the latest default branch, and
	 * answers false when the ticket has moved on or it is the turn of another.
	 * Repeating it changes nothing.
	 */
	async function beginUpdate(input: {
		ticket: number;
		head: string;
		onto: string;
		/** Tickets that cannot go on, so nobody waits for them. */
		ignored?: number[];
	}): Promise<boolean> {
		const { ticket, head, onto, ignored = [] } = input;
		return update(ticket, async (state, base) => {
			const current = known(state, ticket);
			const { updates = [], record } = current;
			const message = `Bring #${ticket} up to date`;
			const { line } = await changesInLine({ snapshot: base });
			if (
				record.head !== head ||
				!finished.includes(record.state) ||
				line.some(
					(other) =>
						other.isBegun &&
						other.ticket !== ticket &&
						!ignored.includes(other.ticket),
				)
			)
				return { message, result: false };
			const last = updates.at(-1);
			const isInterrupted = last?.head === head && !last.conflict;
			if (isInterrupted && last.onto === onto) return { message, result: true };
			// The time stays, so that one that always fails lets others go on.
			const at = isInterrupted ? last.at : now().toISOString();
			const entry = { at, head, onto };
			// The default branch moved on before an interrupted one got anywhere.
			const earlier = isInterrupted ? updates.slice(0, -1) : updates;
			return {
				message,
				result: true,
				document: { ...current, updates: [...earlier, entry] },
			};
		});
	}

	/** Remembers that nothing came of an update, so that it does not count. */
	async function refuseUpdate(ticket: number, head: string) {
		await update(ticket, (state) => {
			const current = known(state, ticket);
			return {
				message: `The update of #${ticket} came to nothing`,
				result: undefined,
				document: {
					...current,
					updates: current.updates?.map((entry, index, { length }) =>
						index === length - 1 && entry.head === head
							? { ...entry, refused: true as const }
							: entry,
					),
				},
			};
		});
	}

	/**
	 * Gives a commit that conflicts with this one of the default branch to its
	 * author. It counts like an update, which it is once the author is done. With
	 * a reason why no agent can do that, a person gets it.
	 */
	async function returnConflict(input: {
		ticket: number;
		id: string;
		head: string;
		onto: string;
		reason?: string | undefined;
	}): Promise<boolean> {
		const { ticket, id, head, onto, reason } = input;
		const isGiven = await update(ticket, (state) => {
			const current = known(state, ticket);
			const message = `Return the conflict of #${ticket}`;
			const { updates = [], record } = current;
			// Somebody pushed or merged meanwhile, so it is about something old.
			if (record.head !== head || !finished.includes(record.state))
				return { message, result: false };
			const next = advance(current, {
				id,
				...(reason === undefined
					? { type: "conflicted", head }
					: { type: "escalated", reason }),
			});
			const result = next.result.kind === "applied";
			if (!result || reason !== undefined)
				return { message, result, ...(result && { document: next.document }) };
			const last = updates.at(-1);
			// An update that turned into this, and not an earlier conflict.
			const begun = last?.head === head && !last.conflict ? last : undefined;
			const entry = {
				at: begun?.at ?? now().toISOString(),
				...{ head, onto, conflict: true as const },
			};
			return {
				message,
				result,
				document: {
					...next.document,
					updates: [...(begun ? updates.slice(0, -1) : updates), entry],
				},
			};
		});
		await carryOut(ticket);
		return isGiven;
	}

	/** Says since when somebody waits for the checks of a commit. */
	async function waitForChecks(ticket: number, head: string): Promise<Date> {
		return update(ticket, (state) => {
			const current = known(state, ticket);
			const message = `Wait for the checks of #${ticket}`;
			if (current.waiting?.head === head)
				return { message, result: new Date(current.waiting.since) };
			const since = now();
			return {
				message,
				result: since,
				document: { ...current, waiting: { head, since: since.toISOString() } },
			};
		});
	}

	/** Records the combined verdict of checks and reviews on one commit. */
	async function review(input: {
		ticket: number;
		id: string;
		head: string;
		verdict: Of<"reviewed">["verdict"];
		/** Set when the project's checks decided it, and no reviewer. */
		failedChecks?: string[];
		humanApprovalRequired: boolean;
		/** Why no agent settles a dispute that the project lets them settle. */
		unsettled?: string | undefined;
	}) {
		const { ticket, failedChecks, unsettled, ...verdict } = input;
		const answer = await update(ticket, (state) => {
			const current = known(state, ticket);
			// The delivery that is returned used up an attempt after all.
			const ledger =
				verdict.verdict === "changes-requested" && current.delivered
					? rejectAttempt(state.ledger, current.delivered.runId)
					: state.ledger;
			const attemptsLeft =
				ticketUsage(ledger, ticket).attempts < config.budgets.maxAttempts;
			const next = advance(current, {
				...verdict,
				type: "reviewed",
				attemptsLeft,
			});
			const message = `Review #${ticket}`;
			if (next.result.kind !== "applied") return { message, ...next };
			// More rounds between the same two opinions settle nothing.
			const { answers, handover } = afterReview(
				config,
				next.document,
				verdict.head,
				failedChecks !== undefined,
			);
			const { waiting: _, ...rest } = next.document;
			const document = {
				...rest,
				answers,
				...(policy !== undefined && { judgedUnder: policy }),
			};
			const unresolved =
				document.record.state === "needs-rework" ? handover : undefined;
			const at = now().toISOString();
			let operations = failedChecks
				? count(config, state.operations, {
						breaker: "failedChecks",
						at,
						ticket,
						detail: auditText(
							`${failedChecks.join(", ")} failed on ${verdict.head}`,
						),
					})
				: forget(state.operations, "failedChecks");
			if (unresolved)
				operations = count(config, operations, {
					breaker: "unresolvedDisputes",
					at,
					ticket,
					detail: `The lead agent and the reviewers disagree about ${verdict.head}`,
				});
			return {
				message,
				ledger,
				operations,
				result: next.result,
				document: unresolved
					? advance(document, {
							id: `${verdict.id}:unresolved`,
							type: "escalated",
							reason: [
								unresolved,
								...(unsettled ? [`${unsettled}.`] : []),
								"The pull request has both sides",
							].join(" "),
						}).document
					: document,
			};
		});
		await carryOut(ticket);
		return answer;
	}

	/**
	 * Ends runs of this ticket that can no longer be alive, and what one left
	 * open whose publication was held back halfway.
	 */
	async function releaseExpired(ticket: number) {
		const state = await load(await store.snapshot(), ticket);
		const expired = activeRuns(state, ticket).filter(
			(run) =>
				(run.until
					? new Date(run.until).getTime()
					: new Date(run.at).getTime() +
						(run.limits.runtimeSeconds ?? longestRun / 1000) * 1000 +
						grace) < now().getTime(),
		);
		const holder = runIn(state, state.document?.record.runId ?? "");
		if (holder?.settled) expired.push(holder);
		for (const { runId, role } of expired) {
			const usage = "unknown";
			const detail = "The run did not report in time";
			if (role !== "implementer") {
				await finishReview({
					ticket,
					runId,
					outcome: "infrastructure-failure",
					usage,
					detail,
				});
				continue;
			}
			// It may have published its work and stopped before saying so.
			const published = await pulls.completePublication(
				known(state, ticket).record,
				runId,
			);
			await update(ticket, (state) => {
				const previous = known(state, ticket).record.head;
				return settle(
					state,
					ticket,
					published ? { runId, usage } : { runId, usage, detail },
					published
						? { type: "published", ...published, previous }
						: { type: "released" },
				);
			});
		}
	}

	/** What a comparison with GitHub showed. */
	type Comparison = {
		/** What the factory was not told. */
		missed?: PlainEvent | undefined;
		/** What checks and people say about a change that waits for its merge. */
		gate?: Awaited<ReturnType<Gate["read"]>>;
	};
	/** The same finding gets the same name, whoever makes it. */
	const nameOfFinding = ({ handled }: TicketRecord) =>
		`recovered:${handled.length}`;

	/** Compares a ticket and its pull request with GitHub. */
	async function compare(document: TicketDocument): Promise<Comparison> {
		const found = await comparePullRequest(document);
		return found.missed
			? found
			: { ...found, missed: await compareTicket(document) };
	}
	async function comparePullRequest({
		record: current,
		authorized,
		reviews = [],
		judgedUnder,
	}: TicketDocument): Promise<Comparison> {
		const { state, pullRequest } = current;
		const id = nameOfFinding(current);
		const settled = state === "verifying" || state === "completed";
		if (pullRequest !== undefined && !settled && !current.mergeCommit) {
			const { head, open, mergeCommit, mergedBy } =
				await pulls.read(pullRequest);
			if (mergeCommit)
				return {
					missed: {
						id,
						type: "merged",
						pullRequest,
						head,
						mergeCommit,
						...(mergedBy !== undefined && { mergedBy }),
					},
				};
			if (!open && state !== "ready-for-human")
				return {
					missed: {
						id,
						type: "escalated",
						reason: "The pull request was closed without merging",
					},
				};
			// A run that is still working reports its own commits.
			if (state !== "in-progress" && current.head && head !== current.head)
				return {
					missed: { id, type: "head-changed", previous: current.head, head },
				};
			const awaitsMerge =
				state === "needs-approval" || state === "ready-to-merge";
			if (gate && awaitsMerge) {
				const found = await gate.read(pullRequest, head);
				const { checksHold, approvedBy, isDisputed } = found;
				const isOutdated =
					judgedUnder !== policy ||
					!reviews.some(
						(review) =>
							review.head === head && review.content === authorized?.content,
					);
				const isWithdrawn =
					state === "ready-to-merge" &&
					(isDisputed || (current.approvedBy && !approvedBy));
				if (!checksHold || isOutdated || isWithdrawn)
					return {
						missed: { id, type: "decision-outdated", head },
						gate: found,
					};
				if (state === "needs-approval" && approvedBy && !isDisputed)
					return {
						missed: { id, type: "approved", head, approvedBy },
						gate: found,
					};
				return { gate: found };
			}
		}
		return {};
	}
	async function compareTicket({
		record: current,
		assessedGrant,
	}: TicketDocument): Promise<PlainEvent | undefined> {
		const { ticket, state } = current;
		const id = nameOfFinding(current);
		const content = await tracker.read(ticket);
		if (!content.open)
			return state === "completed" || state === "ready-for-human"
				? undefined
				: {
						id,
						type: "escalated",
						reason: "The ticket was closed before its work was finished",
					};
		if (state === "blocked")
			return (await tracker.openBlockers(ticket, current.blockedBy)).length
				? undefined
				: { id, type: "unblocked" };
		if (state === "needs-info" && (await tracker.hasReply(ticket, "ask")))
			return { id, type: "clarified" };
		if (
			(state === "needs-info" || state === "ready-for-human") &&
			content.states.includes("ready-for-agent")
		) {
			// Someone put the ticket back in the queue.
			const authorization = await tracker.authorization(ticket);
			// The label may also be an old one that somebody restored.
			if (!authorization || authorization.grant === assessedGrant)
				return undefined;
			if (state === "needs-info") return { id, type: "clarified" };
			return mayApprove(current, authorization)
				? { id, type: "returned", returnedBy: authorization.authorizedBy }
				: undefined;
		}
		return undefined;
	}

	/**
	 * Answers with the work on which a switch lets no agent start. What the ticket
	 * needs may still be possible without one.
	 */
	async function recoverTicket(
		ticket: number,
	): Promise<ScheduledWork | undefined> {
		await releaseExpired(ticket);
		await carryOut(ticket);
		// One finding can hide another, such as a push before a merge.
		for (let round = 0; round < 5; round++) {
			await merges.noteClosing(ticket);
			const { document } = await load(await store.snapshot(), ticket);
			if (!document || document.record.state === "completed") return;
			const { missed: event } = await compare(document);
			if (!event) break;
			await update(ticket, (state) =>
				// The finding is about the ticket as it was when GitHub was asked.
				JSON.stringify(state.document?.record) ===
				JSON.stringify(document.record)
					? { ...apply(state, ticket, event), result: undefined }
					: { message: "", result: undefined },
			);
			await carryOut(ticket);
		}

		const state = await load(await store.snapshot(), ticket);
		const { document } = state;
		if (!document) return;
		const { record: current, awaitingAuthorization, scheduled } = document;
		const { states, contentDigest } = await tracker.read(ticket);
		if (states.length !== 1 || states[0] !== current.state)
			await showState(ticket);
		const work = nextWork(config, current);
		if (
			!work ||
			activeRuns(state, ticket).length ||
			isPaused(state.operations, work)
		)
			return;
		const operation = operationFor(work);
		const { refusal, changedAt } = operation ? await mayStart(operation) : {};
		const startedAt = new Date(scheduled?.at ?? 0);
		/** A start from before somebody changed a switch came to nothing. */
		const isUnderway =
			JSON.stringify(scheduled?.operation) === JSON.stringify(work) &&
			now().getTime() - startedAt.getTime() < patience;
		if (
			isUnderway &&
			!isAfter(changedAt, startedAt) &&
			!isAfter(await mayWork(), startedAt)
		)
			return;
		// Starting a job for it every hour would cost time and change nothing.
		if (refusal) return work;
		if (work.task === "triage" && awaitingAuthorization === contentDigest) {
			// Assessing the same words again would only cost money.
			const authorization = await tracker.authorization(ticket);
			const latest = latestAuthorization(
				document,
				authorization,
				contentDigest,
			);
			if (!authorization || latest?.content !== contentDigest) return;
		}
		await resume(ticket);
	}

	/** Starts whatever a ticket needs next, unless a run already works on it. */
	async function resume(ticket: number) {
		const state = await load(await store.snapshot(), ticket);
		const work = state.document && nextWork(config, state.document.record);
		if (
			!work ||
			activeRuns(state, ticket).length ||
			isPaused(state.operations, work)
		)
			return;
		await options.schedule(ticket, work);
		await update(ticket, (state) => ({
			result: undefined,
			message: `Start ${work.task} of #${ticket} again`,
			document: { ...known(state, ticket), scheduled: startedNow(work) },
		}));
	}

	/**
	 * Puts right whatever went missing: runs that died, events that never came,
	 * steps that were interrupted. Run it on a schedule. It is safe to run at any
	 * time and more than once. A problem with one ticket does not stop the rest.
	 * `heldBack` names tickets on which a switch lets no agent start.
	 */
	async function recover() {
		const failures: { ticket?: number; message: string }[] = [];
		const failed = (ticket?: number) => (error: unknown) => {
			unlessHeldBack(error);
			const message = error instanceof Error ? error.message : String(error);
			failures.push({ message, ...(ticket !== undefined && { ticket }) });
		};
		let snapshot = await store.snapshot();
		const known = await loadOperations(snapshot);
		if (known.pauses.length) {
			for (const pause of known.pauses)
				await pauses.check(pause).catch(failed());
			await pauses.show().catch(failed());
			snapshot = await store.snapshot();
		}
		const existing = ticketsIn(snapshot);
		const heldBack: { ticket: number; work: ScheduledWork }[] = [];
		const tickets = new Set([...existing, ...(await tracker.open())]);
		for (const ticket of tickets)
			try {
				if (!existing.includes(ticket)) await open(ticket);
				else if (!isFinished(await load(snapshot, ticket), ticket)) {
					const work = await recoverTicket(ticket);
					if (work) heldBack.push({ ticket, work });
				}
			} catch (error) {
				failed(ticket)(error);
			} finally {
				if (unshownCosts.has(ticket)) failed(ticket)(unshownCosts.get(ticket));
			}
		return { failures, heldBack };
	}

	const merges = mergeKeeper({
		store,
		tracker,
		wait,
		now,
		policy,
		isCovered: coversMerging(config),
		mergesItself: mergeTarget(config) !== undefined,
		decisionsIn: (document) => adjudicationsThatCount(config, document),
		update,
		saveAnyway,
		advance,
		compare,
	});

	return {
		open,
		sync,
		authorize,
		read,
		readNotice: pauses.readNotice,
		/** Whether people should not merge anything but a repair now. */
		mergesPaused: async () =>
			pauseOf(await loadOperations(await store.snapshot()), "merge") !==
			undefined,
		record,
		describe,
		resume,
		triage,
		claim,
		claimReviews,
		finish,
		stop,
		answer,
		finishReview,
		review,
		waitForChecks,
		verify,
		unverified,
		changesInLine,
		mergeOrder: merges.order,
		noteShown: merges.noteShown,
		planMerge: merges.plan,
		isStillReady: merges.isStillReady,
		/** Writes down what became of a merge, and lets the next one go on. */
		async settleMerge(...about: Parameters<typeof merges.settle>) {
			await merges.settle(...about);
			await carryOutUnlessHeld(about[0].ticket);
		},
		findOwnMerge: merges.findOwn,
		hasPersonDecided: merges.hasPersonDecided,
		beginUpdate,
		refuseUpdate,
		returnConflict,
		recover,
	};
}

/** Milliseconds after which an update no longer keeps others waiting. */
const longestUpdate = 3 * 3_600_000;
/** States of a change that can be merged, or that a person has to approve first. */
const finished: TicketState[] = ["ready-to-merge", "needs-approval"];
/** States that a change goes through again after an update. */
const inProgress: TicketState[] = ["in-review", "needs-rework", "in-progress"];

/** A change that is not merged yet, or not verified since. */
export type InLine = {
	ticket: number;
	state: TicketState;
	head: string;
	pullRequest: number;
	updates: NonNullable<TicketDocument["updates"]>;
	/** An update of it began, and nobody knows what came of it. */
	isInterrupted: boolean;
	/** It is the turn of this one, and the others wait. */
	isBegun: boolean;
};

const isAfter = (moment: Date | undefined, other: Date) =>
	moment !== undefined && moment > other;
const runIn = ({ ledger }: State, runId: string) =>
	ledger.runs.find((run) => run.runId === runId);
const activeRuns = ({ ledger }: State, ticket: number) =>
	ledger.runs.filter((run) => run.ticket === ticket && !run.settled);
/**
 * Runs that came to nothing since the last one that did not, or since a person
 * took over. A useless answer counts for reviews, which have no attempts.
 */
function failuresInARow(
	{ runs }: Ledger,
	ticket: number,
	role: "implementer" | "reviewer",
	/** Reviews run side by side, so each reviewer has a row of its own. */
	agent?: string,
) {
	const settled = runs.filter(
		(run) =>
			run.ticket === ticket &&
			run.role === role &&
			(agent === undefined || run.agent === agent) &&
			run.settled,
	);
	const useful =
		role === "reviewer" ? ["succeeded"] : ["succeeded", "rejected"];
	const last = settled.findLastIndex(
		({ settled }) =>
			settled?.attemptForgiven || useful.includes(settled?.outcome ?? ""),
	);
	return settled.length - 1 - last;
}

/** An equal part of what is left. Time is not used up, so all get it in full. */
const share = (
	{ runtimeSeconds, ...limits }: RunLimits,
	parts: number,
): RunLimits => ({
	...(runtimeSeconds !== undefined && { runtimeSeconds }),
	...Object.fromEntries(
		Object.entries(limits).map(([meter, limit]) => [
			meter,
			/cost/i.test(meter)
				? limit / parts
				: Math.max(1, Math.floor(limit / parts)),
		]),
	),
});

type Content = Awaited<ReturnType<TicketTracker["read"]>>;
const wordsOf = ({ title, body, author, contentDigest }: Content) => ({
	title,
	body,
	author,
	contentDigest,
});
const isFinished = (state: State, ticket: number) =>
	state.document?.record.state === "completed" &&
	!state.document.pending.length &&
	!activeRuns(state, ticket).length;

/** A ticket that waits for a human is not for an App to hand back. */
const mayApprove = (
	{ state }: TicketRecord,
	{ authorizedVia }: Authorization,
) => state !== "ready-for-human" || authorizedVia === undefined;

/** Names whoever stands behind the work from now on. */
function authorizedNow(
	record: TicketRecord,
	authorization: Authorization | undefined,
): TicketRecord {
	if (!authorization) return record;
	const { authorizedBy, authorizedVia } = authorization;
	const { authorizedVia: _, ...rest } = record;
	return {
		...rest,
		authorizedBy,
		...(authorizedVia !== undefined && { authorizedVia }),
	};
}

/**
 * An authorization covers the words the ticket had when it was first seen. It
 * does not extend to later edits, which can come from anyone.
 */
function latestAuthorization(
	{ authorized }: TicketDocument,
	authorization: Authorization | undefined,
	content: string,
) {
	return authorization && authorization.grant !== authorized?.grant
		? { grant: authorization.grant, content }
		: authorized;
}

/**
 * Remembers what a run published even if its result came too late, so that work
 * goes on from that pull request instead of opening a second one.
 */
function withPullRequest(document: TicketDocument, result: RunResult) {
	const { record } = document;
	if (
		result.type !== "published" ||
		record.pullRequest !== undefined ||
		record.mergeCommit !== undefined
	)
		return document;
	const { pullRequest, head } = result;
	return { ...document, record: { ...record, pullRequest, head } };
}

/** Leaves out fields without a value, which strict schemas do not expect. */
function clean<T extends object>(value: T): T {
	return Object.fromEntries(
		Object.entries(value).filter(([, field]) => field !== undefined),
	) as T;
}
