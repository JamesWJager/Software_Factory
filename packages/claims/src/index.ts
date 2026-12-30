import {
	admitRun,
	type DenialReason,
	type RunLimits,
	rejectAttempt,
	type Settlement,
	settleRun,
	ticketUsage,
	type Usage,
} from "../../budget/src/index.js";
import type { ProjectConfig } from "../../config/src/index.js";
import {
	newTicket,
	nextWork,
	type Prerequisite,
	type TicketEvent,
	type TicketRecord,
	type Transition,
	transition,
} from "../../lifecycle/src/index.js";
import type { TriageDecision } from "../../routing/src/index.js";
import {
	change,
	load,
	type Pending,
	type State,
	shortHash,
	type TicketDocument,
	ticketsIn,
} from "./documents.js";
import type {
	PullRequests,
	Schedule,
	StateStore,
	TicketTracker,
} from "./ports.js";

export type * from "./ports.js";

type Of<T extends TicketEvent["type"]> = Extract<TicketEvent, { type: T }>;
/** Events that need no evidence beyond what their sender verified. */
export type PlainEvent = Of<
	| "clarified"
	| "unblocked"
	| "head-changed"
	| "approved"
	| "merged"
	| "verified"
	| "escalated"
	| "returned"
>;
export type Claim =
	| {
			claimed: true;
			limits: RunLimits;
			record: TicketRecord;
			/** The words that were authorized. Work from these alone. */
			title: string;
			body: string;
			author: string;
	  }
	| { claimed: false; reason: "budget"; limits: DenialReason[] }
	| {
			claimed: false;
			reason: "not-available" | "not-permitted" | "blocked" | "escalated";
	  };
export type RunResult =
	| {
			type: "published";
			pullRequest: number;
			head: string;
			/** The commit the run started from, when there was a pull request. */
			previous?: string | undefined;
	  }
	/** The run worked, but did not deliver an acceptable change. */
	| { type: "failed" }
	/** The run was stopped by an outage or a crash. It uses up no attempt. */
	| { type: "released" }
	| { type: "blocked"; by: Prerequisite[] };

const hour = 3_600_000;
/** GitHub stops a job after six hours, so no run can last longer. */
const longestRun = 6 * hour;
/** Time for a run to report its result after it had to stop. */
const grace = hour / 4;

const outcomes = {
	published: "succeeded",
	failed: "rejected",
	released: "infrastructure-failure",
	blocked: "succeeded",
} as const satisfies Record<RunResult["type"], Settlement["outcome"]>;

/** Denials that waiting cannot lift, because the ticket itself used it up. */
const usedUp: DenialReason[] = [
	"attempts",
	"ticket-tokens",
	"ticket-requests",
	"ticket-cost",
];

const notices = {
	"attempts-exhausted":
		"The factory used all its attempts on this ticket. A human has to take over.",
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
export function ticketCoordinator(options: {
	config: ProjectConfig;
	store: StateStore;
	tracker: TicketTracker;
	pulls: PullRequests;
	schedule: Schedule;
	now?: () => Date;
	wait?: (milliseconds: number) => Promise<void>;
}) {
	const {
		config,
		store,
		tracker,
		pulls,
		now = () => new Date(),
		wait = (milliseconds) =>
			new Promise((resolve) => setTimeout(resolve, milliseconds)),
	} = options;
	const update = <T>(ticket: number, decide: Parameters<typeof change<T>>[3]) =>
		change(store, wait, ticket, decide);

	function known(state: State, ticket: number) {
		if (!state.document) throw Error(`Ticket #${ticket} is not open here`);
		return state.document;
	}

	/** Applies an event and puts what it calls for on the list of things to do. */
	function advance(
		document: TicketDocument,
		event: TicketEvent,
	): { result: Transition; document: TicketDocument } {
		const result = transition(config, document.record, event);
		if (result.kind !== "applied") return { result, document };
		const id = shortHash(event.id);
		const steps = result.plan.map((operation, index) => ({
			id: `${id}-${index}`,
			operation,
		}));
		return {
			result,
			document: {
				...document,
				record: result.record,
				pending: [...document.pending, ...steps],
			},
		};
	}

	/** Performs one step, unless the ticket has moved past it. */
	async function perform(record: TicketRecord, { id, operation }: Pending) {
		const { ticket } = record;
		switch (operation.type) {
			case "set-state":
				if (record.state === operation.state)
					await tracker.setState(ticket, operation.state);
				return;
			case "schedule":
				if (
					JSON.stringify(nextWork(config, record)) === JSON.stringify(operation)
				)
					await options.schedule(ticket, operation);
				return;
			case "ask-reporter":
				return tracker.commentOnce(ticket, `ask-${id}`, operation.question);
			case "request-approval":
				if (record.head !== operation.head) return;
				return tracker.commentOnce(
					ticket,
					`approval-${id}`,
					`Commit ${operation.head} needs the approval of a human.`,
				);
			case "notify-owner":
				return tracker.commentOnce(
					ticket,
					`notice-${id}`,
					operation.reason === "escalated"
						? `A human has to take over: ${operation.detail}`
						: notices[operation.reason],
				);
			case "close-ticket":
				return tracker.close(ticket);
		}
	}

	/** Does what is still to do, in order, and then takes it off the list. */
	async function carryOut(ticket: number): Promise<{ scheduled: boolean }> {
		let scheduled = false;
		for (;;) {
			const { document } = await load(await store.snapshot(), ticket);
			if (!document?.pending.length) return { scheduled };
			const { pending, record } = document;
			for (const step of pending) {
				await perform(record, step);
				scheduled ||= step.operation.type === "schedule";
			}
			const done = new Set(pending.map((step) => step.id));
			await update(ticket, (state) => {
				const current = known(state, ticket);
				const left = current.pending.filter((step) => !done.has(step.id));
				return {
					result: undefined,
					message: `Finish steps for #${ticket}`,
					...(left.length < current.pending.length && {
						document: { ...current, pending: left },
					}),
				};
			});
		}
	}

	/** Starts to look after a ticket. Doing so again changes nothing. */
	async function open(ticket: number) {
		await update(ticket, ({ document }) => {
			const record = newTicket(ticket);
			const work = nextWork(config, record);
			return {
				result: undefined,
				message: `Open #${ticket}`,
				...(!document && {
					document: {
						version: 1,
						record,
						pending: work ? [{ id: "opened", operation: work }] : [],
					},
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
			ledger,
			usage: ticketUsage(ledger, ticket),
		};
	}

	async function record(ticket: number, event: PlainEvent) {
		const result = await update(ticket, (state) => ({
			message: `Record ${event.type} for #${ticket}`,
			...advance(known(state, ticket), event),
		}));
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
		const isReady =
			decision.kind === "decided" &&
			decision.event.type === "triaged" &&
			decision.event.outcome === "ready";
		const authorization = isReady
			? await tracker.authorization(ticket)
			: undefined;
		if (decision.kind === "unauthorized" || (isReady && !authorization)) {
			await update(ticket, (state) => ({
				result: undefined,
				message: `Await authorization of #${ticket}`,
				document: {
					...known(state, ticket),
					awaitingAuthorization: contentDigest,
				},
			}));
			return { kind: "unauthorized" };
		}
		const event = {
			...decision.event,
			id: input.id,
			// GitHub says who authorized it, whatever the assessment assumed.
			...(authorization && { authorizedBy: authorization.authorizedBy }),
		} as TicketEvent;
		const result = await update(ticket, (state) => {
			const { awaitingAuthorization: _, ...current } = known(state, ticket);
			const next = advance(current, event);
			return {
				result: next.result,
				message: `Triage #${ticket}`,
				...(next.result.kind === "applied" && {
					document: {
						...next.document,
						...(isReady && { authorizedContent: contentDigest }),
					},
				}),
			};
		});
		await carryOut(ticket);
		return result;
	}

	/**
	 * Gives a ticket to a run, or says why not. At most one run can hold it. The
	 * same run may ask again after an interruption and gets the same answer.
	 */
	async function claim(input: {
		ticket: number;
		runId: string;
		atMost?: Partial<Usage>;
	}): Promise<Claim> {
		const { ticket, runId } = input;
		const content = await tracker.read(ticket);
		const authorization = await tracker.authorization(ticket);
		const blockers = await tracker.openBlockers(ticket);
		const { title, body, author } = content;

		const result = await update<Claim>(ticket, (state) => {
			const current = known(state, ticket);
			const message = `Claim #${ticket}`;
			const refuse = (
				reason: "not-available" | "not-permitted" | "blocked" | "escalated",
				event?: TicketEvent,
			) => ({
				message,
				result: { claimed: false, reason } as const,
				...(event && { document: advance(current, event).document }),
			});
			const escalate = (reason: string) =>
				refuse("escalated", {
					id: `claim:${runId}`,
					type: "escalated",
					reason,
				});

			const mine = state.ledger.runs.find((run) => run.runId === runId);
			if (mine) {
				const holds = !mine.settled && current.record.runId === runId;
				if (!holds) return refuse("not-available");
				const { limits } = mine;
				return {
					message,
					result: {
						claimed: true,
						limits,
						record: current.record,
						title,
						body,
						author,
					},
				};
			}
			const next = advance(current, {
				id: `claim:${runId}`,
				type: "claimed",
				runId,
			});
			if (next.result.kind !== "applied")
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
			if (content.contentDigest !== current.authorizedContent)
				return escalate("The ticket changed after it was authorized");
			if (blockers.length)
				return refuse("blocked", {
					id: `claim:${runId}`,
					type: "blocked",
					by: blockers,
				});
			const admission = admitRun(config, state.ledger, {
				runId,
				ticket,
				role: "implementer",
				at: now().toISOString(),
				...(input.atMost && { atMost: input.atMost }),
			});
			if (!admission.admitted) {
				const { reasons, waitForActiveRuns } = admission;
				const spent = reasons.filter((reason) => usedUp.includes(reason));
				if (spent.length && !waitForActiveRuns)
					return escalate(`This ticket has used up: ${spent.join(", ")}`);
				return {
					message,
					result: { claimed: false, reason: "budget", limits: reasons },
				};
			}
			return {
				message,
				document: next.document,
				ledger: admission.ledger,
				result: {
					claimed: true,
					limits: admission.limits,
					record: next.document.record,
					title,
					body,
					author,
				},
			};
		});
		await carryOut(ticket);
		return result;
	}

	/** Ends a run and moves its ticket, in one step that can be repeated. */
	function settle(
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
		const entry = state.ledger.runs.find((other) => other.runId === runId);
		if (!entry || entry.ticket !== ticket || entry.role !== "implementer")
			throw Error(`Run ${runId} never claimed #${ticket}`);
		// Recovery settled it when it did not report in time.
		if (entry.settled)
			return {
				message,
				result: { kind: "stale", reason: "other-run" } as Transition,
			};
		const ledger = settleRun(state.ledger, {
			...run,
			outcome: outcomes[result.type],
		});
		const attemptsLeft =
			ticketUsage(ledger, ticket).attempts < config.budgets.maxAttempts;
		const event =
			result.type === "failed"
				? { ...result, id, runId, attemptsLeft }
				: { ...result, id, runId };
		// What the run used is charged even when its result comes too late.
		return { message, ledger, ...advance(current, clean(event)) };
	}

	async function finish(input: {
		ticket: number;
		runId: string;
		usage: Settlement["usage"];
		estimated?: true;
		result: RunResult;
	}) {
		const { ticket, result, ...run } = input;
		const answer = await update(ticket, (state) =>
			settle(state, ticket, run, result),
		);
		await carryOut(ticket);
		return answer;
	}

	/** Records the combined verdict of checks and reviews on one commit. */
	async function review(input: {
		ticket: number;
		id: string;
		head: string;
		verdict: Of<"reviewed">["verdict"];
		humanApprovalRequired: boolean;
	}) {
		const { ticket, ...verdict } = input;
		const answer = await update(ticket, (state) => {
			const current = known(state, ticket);
			const last = state.ledger.runs.findLast(
				(run) =>
					run.ticket === ticket &&
					run.role === "implementer" &&
					run.settled?.outcome === "succeeded",
			);
			// A rejected implementation used up an attempt after all.
			const ledger =
				verdict.verdict === "changes-requested" && last
					? rejectAttempt(state.ledger, last.runId)
					: state.ledger;
			const attemptsLeft =
				ticketUsage(ledger, ticket).attempts < config.budgets.maxAttempts;
			const next = advance(current, {
				...verdict,
				type: "reviewed",
				attemptsLeft,
			});
			return {
				message: `Review #${ticket}`,
				...next,
				...(next.result.kind === "applied" && { ledger }),
			};
		});
		await carryOut(ticket);
		return answer;
	}

	/** Ends runs of this ticket that can no longer be alive. */
	async function releaseExpired(ticket: number) {
		const state = await load(await store.snapshot(), ticket);
		const expired = activeRuns(state, ticket).filter(
			(run) =>
				new Date(run.at).getTime() +
					(run.limits.runtimeSeconds ?? longestRun / 1000) * 1000 +
					grace <
				now().getTime(),
		);
		for (const { runId, role } of expired) {
			const usage = "unknown";
			if (role !== "implementer") {
				await update(ticket, (state) => ({
					result: undefined,
					message: `Release stale run for #${ticket}`,
					ledger: state.ledger.runs.find((r) => r.runId === runId)?.settled
						? state.ledger
						: settleRun(state.ledger, {
								runId,
								outcome: "infrastructure-failure",
								usage,
							}),
				}));
				continue;
			}
			// It may have published its work and stopped before saying so.
			const published = await pulls.publishedBy(ticket, runId);
			await update(ticket, (state) => {
				const previous = known(state, ticket).record.head;
				return settle(
					state,
					ticket,
					{ runId, usage },
					published
						? { type: "published", ...published, previous }
						: { type: "released" },
				);
			});
		}
	}

	/** Compares a ticket with GitHub and names what the factory was not told. */
	async function missedEvent(
		current: TicketRecord,
	): Promise<PlainEvent | undefined> {
		const { ticket, state, pullRequest } = current;
		// The same finding gets the same name, whoever makes it.
		const id = `recovered:${current.handled.length}`;
		const settled = state === "verifying" || state === "completed";
		if (pullRequest !== undefined && !settled && !current.mergeCommit) {
			const { head, open, mergeCommit } = await pulls.read(pullRequest);
			if (mergeCommit)
				return { id, type: "merged", pullRequest, head, mergeCommit };
			if (!open && state !== "ready-for-human")
				return {
					id,
					type: "escalated",
					reason: "The pull request was closed without merging",
				};
			// A run that is still working reports its own commits.
			if (state !== "in-progress" && current.head && head !== current.head)
				return { id, type: "head-changed", previous: current.head, head };
		}
		const content = await tracker.read(ticket);
		if (!content.open)
			return settled || state === "ready-for-human"
				? undefined
				: {
						id,
						type: "escalated",
						reason: "The ticket was closed before its work was finished",
					};
		if (state === "blocked")
			return (await tracker.openBlockers(ticket)).length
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
			if (!authorization) return undefined;
			return state === "needs-info"
				? { id, type: "clarified" }
				: { id, type: "returned", returnedBy: authorization.authorizedBy };
		}
		return undefined;
	}

	async function recoverTicket(ticket: number) {
		await releaseExpired(ticket);
		let { scheduled } = await carryOut(ticket);
		// One finding can hide another, such as a push before a merge.
		for (let round = 0; round < 5; round++) {
			const { document } = await load(await store.snapshot(), ticket);
			if (!document || document.record.state === "completed") return;
			const event = await missedEvent(document.record);
			if (!event) break;
			await update(ticket, (state) => ({
				message: `Recover ${event.type} for #${ticket}`,
				...advance(known(state, ticket), event),
			}));
			const next = await carryOut(ticket);
			scheduled ||= next.scheduled;
		}

		const state = await load(await store.snapshot(), ticket);
		const { document } = state;
		if (!document) return;
		const { record: current, awaitingAuthorization } = document;
		const content = await tracker.read(ticket);
		if (content.states.length !== 1 || content.states[0] !== current.state)
			await tracker.setState(ticket, current.state);
		const work = nextWork(config, current);
		if (!work || scheduled || activeRuns(state, ticket).length) return;
		// Assessing the same words again would only cost money.
		if (
			work.task === "triage" &&
			awaitingAuthorization === content.contentDigest &&
			!(await tracker.authorization(ticket))
		)
			return;
		await options.schedule(ticket, work);
	}

	/**
	 * Puts right whatever went missing: runs that died, events that never came,
	 * steps that were interrupted. Run it on a schedule. It is safe to run at any
	 * time and more than once. A problem with one ticket does not stop the rest.
	 */
	async function recover() {
		const failures: { ticket: number; message: string }[] = [];
		const snapshot = await store.snapshot();
		const existing = ticketsIn(snapshot);
		const tickets = new Set([...existing, ...(await tracker.open())]);
		for (const ticket of tickets)
			try {
				if (!existing.includes(ticket)) await open(ticket);
				else if (!isFinished(await load(snapshot, ticket), ticket))
					await recoverTicket(ticket);
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				failures.push({ ticket, message });
			}
		return { failures };
	}

	return { open, read, record, triage, claim, finish, review, recover };
}

const activeRuns = ({ ledger }: State, ticket: number) =>
	ledger.runs.filter((run) => run.ticket === ticket && !run.settled);
const isFinished = (state: State, ticket: number) =>
	state.document?.record.state === "completed" &&
	!state.document.pending.length &&
	!activeRuns(state, ticket).length;

/** Leaves out fields without a value, which strict schemas do not expect. */
function clean<T extends object>(value: T): T {
	return Object.fromEntries(
		Object.entries(value).filter(([, field]) => field !== undefined),
	) as T;
}
