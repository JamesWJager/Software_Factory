import {
	type Admission,
	admitRun,
	type DenialReason,
	type Ledger,
	type RunLimits,
	rejectAttempt,
	renewAttempts,
	type Settlement,
	settleRun,
	ticketUsage,
} from "../../budget/src/index.js";
import type { ProjectConfig } from "../../config/src/index.js";
import { isBlocking } from "../../execution/src/index.js";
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
	type Answer,
	change,
	load,
	type Pending,
	type Review,
	type State,
	shortHash,
	type TicketDocument,
	ticketsIn,
} from "./documents.js";
import type {
	Authorization,
	Gate,
	PullRequests,
	Schedule,
	StateStore,
	TicketTracker,
} from "./ports.js";

export type { Answer, Review } from "./documents.js";
export type * from "./ports.js";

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
type Refusal = "not-available" | "not-permitted" | "blocked" | "escalated";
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
} as const satisfies Record<RunResult["type"], Settlement["outcome"]>;

/** Runs in a row that may end without a result before a person has to look. */
const patienceWithFailures = 3;

/** Denials that waiting cannot lift, because the ticket itself used it up. */
const usedUp: DenialReason[] = [
	"attempts",
	"ticket-tokens",
	"ticket-requests",
	"ticket-cost",
];

/** Remembers whose work is under review, and what it answered to its reviewers. */
function withDelivery(
	document: TicketDocument,
	runId: string,
	agent: string | undefined,
): TicketDocument {
	const { head } = document.record;
	const { answers = [], reviews = [] } = document;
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
			review.result?.findings.some(isBlocking)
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
	return {
		...document,
		answers: answers.map((answer) => ({ ...answer, outcome: "forgiven" })),
	};
}

/** Finds disputes in which a reviewer insists on a place that it named before. */
function withInsistence(document: TicketDocument, head: string) {
	const { answers = [], reviews = [] } = document;
	return answers.map((answer) => {
		const insists = answer.disputes.some(
			(dispute) =>
				isBlocking(dispute) &&
				reviews.some(
					(review) =>
						review.agent === dispute.agent &&
						review.head === head &&
						!review.answered &&
						review.result?.findings.some(
							(finding) => isBlocking(finding) && finding.path === dispute.path,
						),
				),
		);
		return answer.head === head && !answer.outcome && insists
			? { ...answer, outcome: "unresolved" as const }
			: answer;
	});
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

/** Says what a ticket used up, if waiting cannot change that. */
function whatIsUsedUp(
	denial: Extract<Admission, { admitted: false }>,
): string | undefined {
	const spent = denial.reasons.filter((reason) => usedUp.includes(reason));
	return spent.length && !denial.waitForActiveRuns
		? `This ticket has used up: ${spent.join(", ")}`
		: undefined;
}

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
export function ticketOrchestrator(options: {
	config: ProjectConfig;
	store: StateStore;
	tracker: TicketTracker;
	pulls: PullRequests;
	schedule: Schedule;
	/** Nothing when the project lets nobody but people review. */
	gate?: Gate | undefined;
	/** Digest of the settings and the team that decisions rest on. */
	policy?: string | undefined;
	now?: () => Date;
	wait?: (milliseconds: number) => Promise<void>;
}) {
	const {
		config,
		store,
		tracker,
		pulls,
		gate,
		policy,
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
			at: now().toISOString(),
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

	/**
	 * Shows the recorded state on the ticket. Another process can save a newer
	 * state meanwhile, so this ends only when what it showed is still true.
	 */
	async function showState(ticket: number) {
		let shown: string | undefined;
		for (;;) {
			const { document } = await load(await store.snapshot(), ticket);
			if (!document || document.record.state === shown) return;
			shown = document.record.state;
			await tracker.setState(ticket, document.record.state);
		}
	}

	/** Performs one step, unless the ticket has moved past it. */
	async function perform(
		{ record, verifications = [] }: TicketDocument,
		{ id, operation, at }: Pending,
	) {
		const { ticket } = record;
		switch (operation.type) {
			case "set-state":
				if (record.state === operation.state) await showState(ticket);
				return;
			case "schedule":
				if (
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
					`Commit ${operation.head} needs the approval of a human. Somebody with write access can approve the pull request in a review on GitHub. A comment on the pull request afterwards lets the factory notice it at once.`,
				);
			case "set-gate":
				// A newer decision replaces this one, whichever is shown first.
				return gate?.show({
					head: operation.head,
					state: operation.state,
					approvedBy: operation.approvedBy,
					evidence: `gate-${id}`,
					decidedAt: at,
				});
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
				if (!evidence) return;
				const { number, isNew } = await tracker.openOnce(
					correctiveTicket(ticket, evidence),
				);
				// A repair can break the same checks again. It tracks itself.
				if (number === ticket) return;
				if (isNew) await open(number);
				else
					await tracker.commentOnce(
						number,
						`also-${ticket}-${evidence.mergeCommit}`,
						`The same checks failed after ${evidence.mergeCommit}, which merged the work for ticket ${ticket}.`,
					);
				return tracker.commentOnce(
					ticket,
					`corrective-${id}`,
					`Checks failed on the merged commit ${evidence.mergeCommit}: ${namesOfFailed(evidence).join(", ")}. Ticket ${number} tracks the repair. This ticket closes by itself once the checks pass on the development branch.`,
				);
			}
			case "close-ticket": {
				const evidence = verifications.findLast(({ passed }) => passed);
				if (evidence)
					await tracker.commentOnce(
						ticket,
						`verified-${evidence.mergeCommit}`,
						`Verified after the merge: ${evidence.checks.length} checks of the project ended without a failure on ${evidence.commit}.`,
					);
				return tracker.close(ticket);
			}
		}
	}

	/** Does what is still to do, in order, and then takes it off the list. */
	async function carryOut(ticket: number) {
		for (;;) {
			const { document } = await load(await store.snapshot(), ticket);
			if (!document?.pending.length) return;
			const { pending } = document;
			for (const step of pending) await perform(document, step);
			const done = new Set(pending.map((step) => step.id));
			const started = pending.findLast(
				({ operation }) => operation.type === "schedule",
			);
			await update(ticket, (state) => {
				const current = known(state, ticket);
				const left = current.pending.filter((step) => !done.has(step.id));
				return {
					result: undefined,
					message: `Finish steps for #${ticket}`,
					...(left.length < current.pending.length && {
						document: {
							...current,
							pending: left,
							...(started && { scheduled: startedNow(started.operation) }),
						},
					}),
				};
			});
		}
	}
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
						pending: work
							? [{ id: "opened", operation: work, at: now().toISOString() }]
							: [],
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
			/** The words that the latest authorization covers. */
			authorizedContent: document?.authorized?.content,
			workers: document?.workers ?? [],
			reviews: document?.reviews ?? [],
			verifications: document?.verifications ?? [],
			answers: (document?.answers ?? []).filter(({ head }) => head),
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
			return {
				result: undefined,
				message: `Record who authorized #${ticket}`,
				...(!(authorized?.grant === grant && authorized.reported) && {
					document: {
						...current,
						authorized: { grant, content: contentDigest, reported: true },
					},
				}),
			};
		});
	}

	/** Brings one ticket up to date, once something may have happened to it. */
	async function sync(ticket: number) {
		const { document } = await load(await store.snapshot(), ticket);
		if (document) return recoverTicket(ticket);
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
					...(isReady && { authorizedBy: authorization?.authorizedBy }),
				} as TicketEvent;
				const next = advance(document, event);
				return {
					message,
					result: next.result,
					...(next.result.kind === "applied" && { document: next.document }),
				};
			},
		);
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

		const result = await update<Claim>(ticket, (state) => {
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
			const next = advance(current, {
				id: `claim:${runId}`,
				type: "claimed",
				runId,
			});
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
			if (blockers.length)
				return refuse("blocked", {
					id: `claim-refused:${runId}`,
					type: "blocked",
					by: blockers,
				});
			const admission = admitRun(config, state.ledger, {
				runId,
				ticket,
				role: "implementer",
				agent: input.agent,
				at: now().toISOString(),
				...until(holdSeconds),
				...(input.atMost && { atMost: input.atMost }),
			});
			if (!admission.admitted) {
				const { reasons } = admission;
				const spent = whatIsUsedUp(admission);
				if (spent) return escalate(spent);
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
		await carryOut(ticket);
		return result;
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
				document: withPullRequest(current, result),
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
						? withDelivery(next.document, runId, entry.agent)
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
		result: RunResult;
	}) {
		const { ticket, result, ...run } = input;
		const answer = await update(ticket, (state) =>
			settle(state, ticket, run, result),
		);
		await carryOut(ticket);
		return answer;
	}

	/**
	 * Gives reviews of one commit to runs, as many as the budget allows at once.
	 * An agent that worked on the change is refused, whoever chose it.
	 */
	async function claimReviews(input: {
		ticket: number;
		head: string;
		runs: { runId: string; agent: string }[];
		atMost?: RunLimits;
		holdSeconds?: number;
	}): Promise<ReviewClaim> {
		const { ticket, head, runs, atMost = {}, holdSeconds } = input;
		const content = await tracker.read(ticket);
		const result = await update<ReviewClaim>(ticket, (state) => {
			const current = known(state, ticket);
			const message = `Review #${ticket}`;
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
			if (content.contentDigest !== current.authorized?.content)
				return refuse(
					"escalated",
					advance(current, {
						id: `review-refused:${runs[0]?.runId}`,
						type: "escalated",
						reason: "The ticket changed after it was authorized",
					}).document,
				);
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
					const spent = whatIsUsedUp(admission);
					if (spent)
						return refuse(
							"escalated",
							advance(current, {
								id: `review-refused:${runId}`,
								type: "escalated",
								reason: spent,
							}).document,
						);
					const { scheduled: _, ...waiting } = current;
					return {
						message,
						result: {
							claimed: false,
							reason: "budget",
							limits: admission.reasons,
						},
						document: waiting,
					};
				}
				ledger = admission.ledger;
				admitted.push({ runId, agent, limits: admission.limits });
			}
			const done = (current.reviews ?? []).filter((review) => review.result);
			return {
				message,
				ledger,
				result: {
					claimed: true,
					runs: admitted,
					record: current.record,
					...wordsOf(content),
				},
				document: {
					...current,
					reviews: [
						...done,
						...admitted.map(({ runId, agent }) => ({
							runId,
							agent,
							head,
							content: content.contentDigest,
						})),
					],
				},
			};
		});
		await carryOut(ticket);
		return result;
	}

	/**
	 * Ends one review. Without a result, another run has to do it again. A result
	 * for a commit that is no longer the latest is kept, but decides nothing.
	 */
	async function finishReview(input: {
		ticket: number;
		runId: string;
		usage: Settlement["usage"];
		estimated?: true;
		outcome: Settlement["outcome"];
		result?: Omit<NonNullable<Review["result"]>, "at">;
	}) {
		const { ticket, result, ...settlement } = input;
		const { runId } = settlement;
		await update(ticket, (state) => {
			const current = known(state, ticket);
			const message = `Finish review of #${ticket}`;
			const entry = state.ledger.runs.find((run) => run.runId === runId);
			if (entry?.role !== "reviewer" || entry.ticket !== ticket)
				throw Error(`Run ${runId} never reviewed #${ticket}`);
			// It was given up, or this is a repetition.
			if (entry.settled) return { message, result: undefined };
			const ledger = settleRun(state.ledger, settlement);
			const reviews = (current.reviews ?? []).flatMap((review) =>
				review.runId !== runId
					? [review]
					: result
						? [{ ...review, result: { ...result, at: now().toISOString() } }]
						: [],
			);
			const document = { ...current, reviews };
			const isHopeless =
				!result &&
				failuresInARow(ledger, ticket, "reviewer", entry.agent) >=
					patienceWithFailures;
			return {
				message,
				result: undefined,
				ledger,
				document: isHopeless
					? advance(document, {
							id: `run:${runId}:escalated`,
							type: "escalated",
							reason: `${patienceWithFailures} reviews in a row${entry.agent === undefined ? "" : ` by ${entry.agent}`} ended without a result. Their logs say why`,
						}).document
					: document,
			};
		});
		await carryOut(ticket);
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
		humanApprovalRequired: boolean;
	}) {
		const { ticket, ...verdict } = input;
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
			const answers = withInsistence(next.document, verdict.head);
			const { waiting: _, ...rest } = next.document;
			const document = {
				...rest,
				answers,
				...(policy !== undefined && { judgedUnder: policy }),
			};
			const { length } = answers.filter((a) => a.outcome === "unresolved");
			const { maxDisagreementRounds: most } = config.budgets;
			const isUnresolved =
				document.record.state === "needs-rework" &&
				most !== undefined &&
				length >= most;
			return {
				message,
				ledger,
				result: next.result,
				document: isUnresolved
					? advance(document, {
							id: `${verdict.id}:unresolved`,
							type: "escalated",
							reason: `The lead agent and the reviewers still disagree after ${length} round${length === 1 ? "" : "s"}. The pull request has both sides`,
						}).document
					: document,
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
				(run.until
					? new Date(run.until).getTime()
					: new Date(run.at).getTime() +
						(run.limits.runtimeSeconds ?? longestRun / 1000) * 1000 +
						grace) < now().getTime(),
		);
		for (const { runId, role } of expired) {
			const usage = "unknown";
			if (role !== "implementer") {
				await finishReview({
					ticket,
					runId,
					outcome: "infrastructure-failure",
					usage,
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
					{ runId, usage },
					published
						? { type: "published", ...published, previous }
						: { type: "released" },
				);
			});
		}
	}

	/** Compares a ticket with GitHub and names what the factory was not told. */
	async function missedEvent({
		record: current,
		assessedGrant,
		authorized,
		reviews = [],
		judgedUnder,
	}: TicketDocument): Promise<PlainEvent | undefined> {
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
			const awaitsMerge =
				state === "needs-approval" || state === "ready-to-merge";
			if (gate && awaitsMerge) {
				const { checksHold, approvedBy, isDisputed } = await gate.read(
					pullRequest,
					head,
				);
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
					return { id, type: "decision-outdated", head };
				if (state === "needs-approval" && approvedBy && !isDisputed)
					return { id, type: "approved", head, approvedBy };
			}
		}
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
			return state === "needs-info"
				? { id, type: "clarified" }
				: { id, type: "returned", returnedBy: authorization.authorizedBy };
		}
		return undefined;
	}

	async function recoverTicket(ticket: number) {
		await releaseExpired(ticket);
		await carryOut(ticket);
		// One finding can hide another, such as a push before a merge.
		for (let round = 0; round < 5; round++) {
			const { document } = await load(await store.snapshot(), ticket);
			if (!document || document.record.state === "completed") return;
			const event = await missedEvent(document);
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
		if (!work || activeRuns(state, ticket).length) return;
		const isUnderway =
			JSON.stringify(scheduled?.operation) === JSON.stringify(work) &&
			now().getTime() - new Date(scheduled?.at ?? 0).getTime() < patience;
		if (isUnderway) return;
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
		if (!work || activeRuns(state, ticket).length) return;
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

	return {
		open,
		sync,
		authorize,
		read,
		record,
		resume,
		triage,
		claim,
		claimReviews,
		finish,
		answer,
		finishReview,
		review,
		waitForChecks,
		verify,
		unverified,
		recover,
	};
}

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
