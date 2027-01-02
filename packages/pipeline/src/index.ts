import {
	type Answer,
	conflictOf,
	judges,
	operationOf,
	type PullRequests,
	type RunResult,
	type TicketTracker,
	type ticketOrchestrator,
} from "../../claims/src/index.js";
import type { ProjectConfig } from "../../config/src/index.js";
import type { Change } from "../../contracts/src/index.js";
import { type Dispute, isBlocking } from "../../execution/src/index.js";
import {
	nextWork,
	type ScheduledWork,
	type TicketRecord,
} from "../../lifecycle/src/index.js";
import { authorize, coversMerging } from "../../policy/src/index.js";
import { canDo } from "../../registry/src/index.js";
import {
	type Candidate,
	routeTicket,
	type TicketText,
	triageTicket,
} from "../../routing/src/index.js";
import {
	HeldBack,
	type MayStart,
	type MayWork,
	unlessHeldBack,
} from "../../switches/src/index.js";
import type { Verdict } from "../../validation/src/index.js";
import { clearanceSteps, type Occasion, type Proposals } from "./clearance.js";
import { conflictSteps } from "./conflicts.js";
import {
	type Assemble,
	attemptOf,
	describeRun,
	type HandedRun,
	type Handoff,
	handRun,
	messageOf,
	nothingUsed,
	type Times,
} from "./handoff.js";
import { mergeSteps, type PullRequestMerger } from "./merging.js";
import { orderSteps } from "./order.js";
import {
	type ChangeReader,
	findingsOf,
	type ReviewPublisher,
	reviewSteps,
	storyOf,
} from "./review.js";
import {
	type RuleReader,
	standingSteps,
	type TargetReader,
} from "./standing.js";
import { type NameOf, renderAnswer, withConflicts } from "./texts.js";
import { type BranchUpdater, updateSteps } from "./updating.js";
import {
	type HistoryReader,
	type ResultReader,
	verificationSteps,
} from "./verification.js";

/** What made the factory start, whoever reported it. */
export type FactoryEvent =
	/** Something may have changed on a ticket. */
	| {
			kind: "ticket";
			ticket: number;
			/** The words that somebody just added the authorizing label to. */
			authorized?: { contentDigest: string; at: Date } | undefined;
	  }
	/** Somebody wrote on a pull request, which may be the factory's. */
	| { kind: "pull-request"; pullRequest: number }
	/** Checks of the project ended on the branch of a ticket. */
	| { kind: "checks"; ticket: number }
	/** Checks ended on the development branch. */
	| { kind: "development-checks" }
	/**
	 * Something may have changed about the clearance of a pull request that is not
	 * the factory's.
	 */
	| ({ kind: "clearance" } & Occasion)
	/** The factory asked itself to do what a ticket needs next. */
	| { kind: "work"; ticket: number }
	/** Time to look for whatever went missing. */
	| { kind: "recover" }
	| { kind: "ignored"; reason: string };

export type { Proposals } from "./clearance.js";
export { gateCheck, judgeChecks } from "./gate.js";
export { attemptOf, type Handoff, handoffSchema } from "./handoff.js";
export type { PullRequestMerger } from "./merging.js";
export type { RuleReader } from "./standing.js";

type Orchestrator = ReturnType<typeof ticketOrchestrator>;
type Publisher = ChangeReader &
	HistoryReader &
	BranchUpdater &
	PullRequestMerger &
	TargetReader &
	Pick<PullRequests, "commentInPlace"> & {
		ticketOf(pullRequest: number): Promise<number | undefined>;
		foreignBranch(record: TicketRecord): Promise<string | undefined>;
		publish(input: {
			record: TicketRecord;
			runId: string;
			agent: string;
			change: Change;
			title: string;
			description: string;
			/** `refused` means that GitHub does not take what a merge brings. */
		}): Promise<{ pullRequest: number; head: string } | "refused">;
	};

/** Tasks that have a job. The factory does not start others yet. */
export const runnableTasks: readonly string[] = [
	"triage",
	"implement",
	"rework",
	"review",
	"verify",
];

/**
 * The trusted steps between a ticket and its pull request. A run of an agent
 * lies between `handle` and `publish`, in a job that cannot reach GitHub. Either
 * step can be repeated, by the same process or another one.
 */
export function ticketPipeline(options: {
	config: ProjectConfig;
	team: Candidate[];
	factory: Orchestrator;
	tracker: Pick<TicketTracker, "read" | "openBlockers" | "authorization"> &
		Pick<TicketTracker, "commentOnce">;
	pulls: Publisher;
	proposals: Proposals;
	rule: RuleReader;
	reviews: ReviewPublisher | undefined;
	/** Agents that review every change. */
	required: string[];
	results: ResultReader;
	assemble: Assemble;
	/** The trusted commit that this process works from. */
	base: string;
	times: Times;
	nameOf: NameOf;
	/** Asked before agents start, and before what they made is published. */
	mayWork: MayWork;
	/** Asked before agents start, for the kind of work that they do. */
	mayStart: MayStart;
}) {
	const {
		config,
		team,
		factory,
		tracker,
		pulls,
		assemble,
		base,
		times,
		nameOf,
		mayWork,
		mayStart,
	} = options;
	const review = reviewSteps(options);
	const { verify, verifyAll } = verificationSteps(options);
	const { updateNext, settleConflict } = updateSteps(options);
	const standing = standingSteps(options);
	const { mergeNext } = mergeSteps({
		...options,
		standing,
		settleConflict,
	});
	const { showOrder } = orderSteps({ ...options, standing });
	const clearances = clearanceSteps(options);
	const { tellConflicts } = conflictSteps({
		...options,
		branch: standing.branch,
	});

	/** Decides on a ticket by rules alone, for the words it has now. */
	async function triage(ticket: number, runId: string): Promise<string> {
		for (let attempt = 1; ; attempt++) {
			const content = await factory.read(ticket);
			const authorization = await tracker.authorization(ticket);
			const blockedBy = await tracker.openBlockers(ticket);
			const routing = routeTicket(config, team, content);
			const decision = triageTicket(
				{ blockedBy, authorizedBy: authorization?.authorizedBy },
				routing,
			);
			const { kind } = await factory.triage({
				ticket,
				id: `triage:${runId}`,
				contentDigest: content.contentDigest,
				decision,
			});
			// Somebody is editing it. The new words need an answer of their own.
			if (kind === "changed" && attempt < 3) continue;
			return `Triage of #${ticket}: ${kind}`;
		}
	}

	async function implement(
		ticket: number,
		runId: string,
	): Promise<{ handoff?: Handoff; note: string }> {
		const { record: current } = await factory.read(ticket);
		const branch = current && (await pulls.foreignBranch(current));
		if (branch !== undefined) {
			const reason = `The branch ${branch} has commits that are not the factory's. Move or delete it first`;
			await factory.record(ticket, {
				id: `foreign-branch:${runId}`,
				type: "escalated",
				reason,
			});
			return { note: `#${ticket}: ${reason}` };
		}
		const words = await factory.read(ticket);
		const lead = leadBy(words);
		if (lead === undefined) return withoutLead(ticket, runId);
		return start({
			runId,
			ticket,
			words,
			base,
			task: { agent: lead, task: "implement" },
		});
	}

	/** Gives a change back to its author, with what the reviewers found. */
	async function rework(
		ticket: number,
		runId: string,
	): Promise<{ handoff?: Handoff; note: string }> {
		const words = await factory.read(ticket);
		const change = words.record && (await review.subject(words.record));
		if (!change) {
			await factory.sync(ticket);
			return { note: `The pull request for #${ticket} changed meanwhile` };
		}
		const { head, title, body } = change;
		const findings = findingsOf(words, head);
		const canReview = authorize(config, "reviewer", "recommend-approval");
		const failures = await review.failuresOn(head);
		const conflict = conflictOf(words.updates, head);
		if (
			!findings.some(isBlocking) &&
			!failures.length &&
			conflict === undefined &&
			canReview.allowed
		) {
			await factory.record(ticket, {
				id: `decision-outdated:${runId}`,
				type: "decision-outdated",
				head,
			});
			return {
				note: `#${ticket} is looked at again, because nothing is left to correct`,
			};
		}
		const author = team.find(({ id }) => id === words.lead);
		const lead = author && canDo(author, "rework") ? author.id : leadBy(words);
		if (lead === undefined) return withoutLead(ticket, runId);
		const against = conflict ?? (await pulls.difference(head)).against;
		return start({
			runId,
			ticket,
			words,
			base: head,
			task: {
				agent: lead,
				task: "rework",
				change: {
					against,
					...(conflict !== undefined && {
						conflict: { own: head, theirs: conflict },
					}),
					title,
					body,
					failures,
					findings,
					...storyOf(words),
				},
			},
		});
	}

	function leadBy(words: TicketText) {
		const routing = routeTicket(config, team, words);
		return routing.kind === "assigned" ? routing.lead : undefined;
	}
	async function withoutLead(ticket: number, runId: string) {
		const reason = "The rules no longer assign an agent to this ticket";
		await factory.record(ticket, {
			id: `unroutable:${runId}`,
			type: "escalated",
			reason,
		});
		return { note: `#${ticket}: ${reason}` };
	}

	/** Claims a ticket for a run that writes, and describes that run. */
	async function start({
		ticket,
		runId,
		words,
		base,
		task,
	}: {
		ticket: number;
		runId: string;
		/** The ticket that the run was prepared for. */
		words: { contentDigest: string };
		base: string;
		task: Omit<Parameters<Assemble>[0], "ticket">;
	}): Promise<{ handoff?: Handoff; note: string }> {
		const { agent } = task;
		const claim = await factory.claim({
			ticket,
			runId,
			agent,
			atMost: { runtimeSeconds: times.runtimeSeconds },
			holdSeconds: times.holdSeconds,
		});
		if (!claim.claimed)
			return { note: `#${ticket} was not claimed: ${claim.reason}` };
		const { title, body, contentDigest, limits, record } = claim;
		try {
			if (contentDigest !== words.contentDigest)
				throw Error(`#${ticket} changed while its work was prepared`);
			if (record.head !== undefined && record.head !== base)
				throw Error(`#${ticket} got a new commit while it was prepared`);
			const run = handRun({
				config,
				assemble,
				times,
				limits,
				task: {
					...task,
					ticket: { number: ticket, title, body, contentDigest },
				},
				run: { runId, base, canEdit: true },
			});
			await factory.describe(ticket, [describeRun(config, run)]);
			return {
				handoff: { version: 1, runs: [run] },
				note: `#${ticket} goes to ${agent}`,
			};
		} catch (error) {
			// Nothing ran, so the ticket must not wait until the claim expires.
			await factory.finish({
				ticket,
				runId,
				usage: nothingUsed,
				detail: messageOf(error),
				result:
					error instanceof HeldBack
						? { type: "stopped", outcome: "infrastructure-failure", by: error }
						: { type: "released" },
			});
			throw error;
		}
	}

	/**
	 * Ends what an earlier attempt of the same workflow left. GitHub starts
	 * another attempt only when all jobs of the one before have ended.
	 */
	async function endEarlierAttempt(ticket: number, runId: string) {
		const own = attemptOf(runId);
		const { ledger } = await factory.read(ticket);
		for (const run of ledger.runs) {
			const other = attemptOf(run.runId);
			if (
				run.ticket !== ticket ||
				run.settled ||
				other.workflow !== own.workflow ||
				other.number >= own.number
			)
				continue;
			const ended = {
				ticket,
				runId: run.runId,
				usage: "unknown" as const,
				detail: "The workflow was started again",
			};
			if (run.role === "reviewer")
				await factory.finishReview({
					...ended,
					outcome: "infrastructure-failure",
				});
			else await factory.finish({ ...ended, result: { type: "released" } });
		}
	}

	async function work(
		ticket: number,
		runId: string,
		/** Set when only this may be done, and something else is left alone. */
		only?: ScheduledWork["task"],
	): Promise<{ handoff?: Handoff; note: string }> {
		const { record: found } = await factory.read(ticket);
		if (!found) return { note: `#${ticket} is not open here` };
		await endEarlierAttempt(ticket, runId);
		const { record = found } = await factory.read(ticket);
		// The records decide. A message that asks for work can be old or forged.
		const next = nextWork(config, record)?.task;
		if (only && next !== only) return { note: `#${ticket} moved on meanwhile` };
		if (next === "triage") return { note: await triage(ticket, runId) };
		if (next === "implement") return implement(ticket, runId);
		if (next === "rework") return rework(ticket, runId);
		if (next === "review") return review.begin(ticket, runId);
		if (next === "verify") return { note: await verify(ticket, runId) };
		return { note: `#${ticket} needs nothing that has a job: ${record.state}` };
	}

	/** Reports on several tickets. A problem with one has not stopped the rest. */
	function summary(
		quiet: string,
		{
			notes,
			failures,
		}: {
			notes: string[];
			failures: { ticket?: number; message: string }[];
		},
	) {
		if (!failures.length) return { note: notes.join("\n") || quiet };
		throw Error(
			`Some things could not be brought up to date:\n${failures
				.map(({ ticket, message }) =>
					ticket === undefined ? message : `#${ticket}: ${message}`,
				)
				.join("\n")}`,
		);
	}

	/**
	 * Does for these tickets what needs no agent, such as a decision for which all
	 * reviews are in. The switch for exactly this work refused before and stays
	 * closed for the rest of the job, so nothing here can claim a run.
	 */
	async function withoutAgents(
		tickets: Awaited<ReturnType<typeof factory.recover>>["heldBack"],
		runId: string,
	) {
		const notes: string[] = [];
		const failures: { ticket: number; message: string }[] = [];
		for (const { ticket, work: held } of tickets)
			await work(ticket, runId, held.task).then(
				({ note }) => notes.push(note),
				(error) =>
					failures.push({ ticket, message: messageOf(unlessHeldBack(error)) }),
			);
		return { notes, failures };
	}

	async function recover(runId: string) {
		// Each step is for something else, so trouble with one stops no other.
		const failed = (error: unknown) => ({
			notes: [],
			failures: [{ message: messageOf(error) }],
		});
		const steps = [
			await factory
				.recover()
				.then(async ({ failures, heldBack }) => {
					const { notes, failures: more } = await withoutAgents(
						heldBack,
						runId,
					);
					return { notes, failures: [...failures, ...more] };
				})
				.catch(failed),
			await verifyAll(runId).catch(failed),
			await clearances
				.refresh({ everywhere: true })
				.then((note) => ({
					notes: note === undefined ? [] : [note],
					failures: [],
				}))
				.catch(failed),
		];
		return summary("All tickets are up to date", {
			notes: steps.flatMap(({ notes }) => notes),
			failures: steps.flatMap(({ failures }) => failures),
		});
	}

	/** Reacts to an event. A handoff in the answer calls for a run of an agent. */
	async function handle(
		event: FactoryEvent,
		runId: string,
	): Promise<{ handoff?: Handoff; note: string }> {
		if (event.kind === "ignored") return react(event, runId);
		const answer = await react(event, runId).catch(async (error) => {
			unlessHeldBack(error);
			// Trouble with one ticket must not keep the others behind.
			throw Error(await withFollowUps(messageOf(error), runId, event), {
				cause: error,
			});
		});
		const note = await withFollowUps(answer.note, runId, event);
		const { handoff } = answer;
		if (!handoff) return { note };
		const nothing = {
			usage: nothingUsed,
			outcome: "infrastructure-failure" as const,
		};
		try {
			// The last moment before the jobs with the agents start.
			await mayWork();
		} catch (error) {
			if (error instanceof HeldBack)
				await stopAll(handoff, error, () => nothing);
			throw error;
		}
		const [run] = handoff.runs;
		if (!run) throw Error("A request needs a run");
		const { refusal } = await mayStart(operationOf[run.request.task]);
		if (!refusal) return { handoff, note };
		await stopAll(handoff, refusal, () => nothing);
		return { note: `${note}\nIt does not start after all. ${refusal.message}` };
	}

	const nextAfter = async (runId: string, event?: FactoryEvent) =>
		mergeNext(runId, event && (await ticketOf(event)));
	/** The ticket that an event is about, if the records know it. */
	async function ticketOf(event: FactoryEvent) {
		switch (event.kind) {
			case "ticket":
			case "checks":
				return event.ticket;
			case "pull-request":
				return pulls.ticketOf(event.pullRequest);
			default:
				return undefined;
		}
	}

	/**
	 * Whatever just happened can make it the turn of another pull request, or
	 * matter for one that an admin cleared. If this fails, what was done before
	 * still counts, and a later start tries again.
	 */
	async function withFollowUps(
		note: string,
		runId: string,
		event?: FactoryEvent,
	) {
		const update = await updateNext(runId).catch(
			(error) => `No pull request was brought up to date: ${messageOf(error)}`,
		);
		// A project at a lower level can only have something left over from before.
		const isAboutMerges = coversMerging(config) || event?.kind === "recover";
		const merged = isAboutMerges
			? await nextAfter(runId, event).catch(
					(error) => `No pull request was merged: ${messageOf(error)}`,
				)
			: undefined;
		const order = isAboutMerges
			? await showOrder({ again: event?.kind === "recover" }).catch(
					(error) => `The order of merges is not shown: ${messageOf(error)}`,
				)
			: undefined;
		const cleared =
			event?.kind === "clearance" || event?.kind === "recover"
				? undefined
				: await clearances
						.refresh(event?.kind === "pull-request" ? event : {})
						.catch(messageOf);
		const conflicts = await tellConflicts().catch(
			(error) => `Conflicts were not looked for: ${messageOf(error)}`,
		);
		return [note, update, merged, order, cleared, conflicts]
			.filter((part) => part !== undefined)
			.join("\n");
	}

	async function react(
		event: FactoryEvent,
		runId: string,
	): Promise<{ handoff?: Handoff; note: string }> {
		switch (event.kind) {
			case "ignored":
				return { note: event.reason };
			case "ticket": {
				const { ticket, authorized } = event;
				const notice = await factory.readNotice(ticket);
				if (notice === "resumed")
					return { note: `A pause ended. ${(await recover(runId)).note}` };
				if (notice) return { note: "The factory stays as it is" };
				if (authorized) await factory.authorize({ ticket, ...authorized });
				await factory.sync(ticket);
				return { note: `#${ticket} is up to date` };
			}
			case "pull-request": {
				const ticket = await pulls.ticketOf(event.pullRequest);
				if (ticket === undefined)
					return { note: "The factory did not open this" };
				await factory.sync(ticket);
				return { note: `#${ticket} is up to date` };
			}
			case "checks":
				// Whatever waited for them can go on now.
				await factory.sync(event.ticket);
				return work(event.ticket, runId);
			case "clearance":
				return {
					note: (await clearances.refresh(event)) ?? "Nothing to let through",
				};
			case "development-checks":
				return summary(
					"No merge waits for verification",
					await verifyAll(runId),
				);
			case "work":
				return work(event.ticket, runId);
			case "recover":
				return recover(runId);
		}
	}

	/** Tickets an agent says it waits for, if waiting for them makes sense. */
	async function realBlockers(numbers: number[]) {
		const found = await Promise.all(
			numbers.map((number) =>
				tracker.read(number).then(
					({ open }) => open,
					() => false,
				),
			),
		);
		return numbers.filter((_, index) => found[index]);
	}

	/** Ends runs with what a trusted check made of the output of each. */
	async function publish(
		handoff: Handoff,
		verdicts: Verdict[],
	): Promise<string> {
		const [run] = handoff.runs;
		const [verdict] = verdicts;
		if (!run || !verdict || verdicts.length !== handoff.runs.length)
			throw Error("Every run needs a verdict");
		try {
			await mayWork();
			return await withFollowUps(
				await (judges(run.request.task)
					? review.end(handoff, verdicts)
					: publishChange(run, verdict)),
				run.request.runId,
			);
		} catch (error) {
			// After a fault, this job can run again and publish what was paid for.
			if (error instanceof HeldBack && error.reason !== "unreadable")
				await stopAll(handoff, error, (index) =>
					unpublished(verdicts[index] as Verdict, error.message),
				);
			throw error;
		}
	}

	/** What is recorded about a run whose result was held back. */
	const unpublished = (verdict: Verdict, reason: string) => ({
		...verdict.settlement,
		detail: [
			...("reason" in verdict ? [`${verdict.reason}.`] : []),
			`Its result was not published. ${reason}`,
		].join(" "),
	});
	/** Ends runs because a switch does not let them go on. Publishes nothing. */
	async function stopAll(
		{ runs }: Handoff,
		by: HeldBack,
		endOf: (index: number) => Omit<
			Parameters<typeof factory.stop>[1],
			"runId" | "detail"
		> & {
			detail?: string;
		},
	) {
		for (const [index, { request }] of runs.entries()) {
			const { ticket, runId, task } = request;
			const run = { detail: by.message, ...endOf(index), runId };
			if (judges(task))
				await factory.finishReview({ ticket, ...run, stoppedBy: by });
			else await factory.stop(ticket, run, by);
		}
	}

	/** Publishes only an accepted change of the run that still holds the ticket. */
	async function publishChange(
		{
			request: { runId, ticket, agent, base, task, merge },
			provenance,
		}: HandedRun,
		verdict: Verdict,
	): Promise<string> {
		const { usage, estimated } = verdict.settlement;
		const finish = (result: RunResult) =>
			factory.finish({
				ticket,
				runId,
				usage,
				...(estimated && { estimated }),
				...("reason" in verdict && { detail: verdict.reason }),
				result,
			});
		const author = `The ${nameOf(agent)} agent`;
		const explain = (reason: string) =>
			tracker.commentOnce(
				ticket,
				`run-${runId.replace(/[^\w.-]/g, "-")}`,
				reason,
			);

		const known = await factory.read(ticket);
		const { record, authorizedContent } = known;
		if (record?.runId !== runId) {
			await finish({ type: "released" });
			return `${runId} no longer holds #${ticket}, so nothing was published`;
		}
		// The event that says what was approved can arrive after the work began.
		if (authorizedContent !== provenance.ticket.contentDigest) {
			await finish({ type: "released" });
			const reason =
				"The words this run worked on are not the ones that were approved";
			await factory.record(ticket, {
				id: `unapproved:${runId}`,
				type: "escalated",
				reason,
			});
			return `#${ticket}: ${reason}`;
		}
		const findings = findingsOf(known, base);
		/** What the run says about findings. A number without one says nothing. */
		const disputed = (disputes: Dispute[]) =>
			disputes.flatMap(({ finding, reason }) => {
				const found = findings[finding - 1];
				// What an uninvolved agent decided is not open to dispute any more.
				if (!found || found.upheld !== undefined) return [];
				const { agent, severity, path, line, problem } = found;
				const place = { path, ...(line !== undefined && { line }) };
				return [{ agent, severity, ...place, problem, reason }];
			});
		type Said = Pick<Answer, "correction" | "disputes">;
		const save = (said: Said) => factory.answer({ ticket, runId, ...said });
		/** Puts it beside the reviews, before they start again. */
		const show = (pullRequest: number, head: string, said: Said) =>
			pulls.commentOnce(
				pullRequest,
				`answer-${runId}`,
				renderAnswer({ agent, head, ...said }, nameOf),
			);
		switch (verdict.status) {
			case "accepted": {
				const { change, title } = verdict;
				const description = withConflicts(verdict);
				const said: Said = {
					correction: { title, description },
					disputes: disputed(verdict.disputes),
				};
				if (task === "rework") await save(said);
				const published = await pulls.publish({
					record,
					runId,
					agent,
					change,
					title,
					description,
				});
				if (published === "refused") {
					// In this order, an interruption starts no other run.
					await factory.record(ticket, {
						id: `refused:${runId}`,
						type: "escalated",
						reason:
							"An agent resolved the conflict with the default branch, but GitHub did not let the factory publish the result. That usually happens when a workflow file changed on the default branch, which only a person may bring in. Merge the default branch into the pull request, and then add `ready-for-agent` yourself",
					});
					await finish({ type: "released" });
					return `Only a person can bring #${ticket} up to date`;
				}
				if (task === "rework")
					await show(published.pullRequest, published.head, said);
				await finish({
					type: "published",
					...published,
					previous: record.head,
				});
				return `Published #${published.pullRequest} for #${ticket}`;
			}
			case "disputed": {
				if (merge !== undefined) {
					await explain(
						`${author} did not resolve the conflict with the default branch.`,
					);
					await finish({ type: "failed" });
					return `The run for #${ticket} left the conflict as it is`;
				}
				const open = findings.filter(
					(finding, index) =>
						isBlocking(finding) &&
						(finding.upheld !== undefined ||
							!verdict.disputes.some(
								(dispute) => dispute.finding === index + 1,
							)),
				);
				const said: Said = { disputes: disputed(verdict.disputes) };
				if (
					open.length ||
					!said.disputes.length ||
					record.pullRequest === undefined
				) {
					await explain(
						open.some(({ upheld }) => upheld !== undefined)
							? `${author} changed nothing, although an agent with no part in the change had decided that something has to be corrected.`
							: `${author} changed nothing and did not answer what the reviewers found.`,
					);
					await finish({ type: "failed" });
					return `The run for #${ticket} answered nothing that was asked`;
				}
				await save(said);
				await show(record.pullRequest, base, said);
				await finish({ type: "disputed" });
				return `The lead of #${record.pullRequest} disputes what the reviews found`;
			}
			case "blocked": {
				const by = await realBlockers(verdict.by);
				if (by.length) {
					await explain(
						`${author} found that other work has to come first: ${verdict.reason}`,
					);
					await finish({ type: "blocked", by });
					return `#${ticket} waits for ${by.map((n) => `#${n}`).join(", ")}`;
				}
				await explain(
					`${author} said that it has to wait, but named no open ticket.`,
				);
				await finish({ type: "failed" });
				return `The run for #${ticket} waits for no open ticket`;
			}
			case "rejected":
				if (verdict.needsPerson) {
					await factory.record(ticket, {
						id: `needs-person:${runId}`,
						type: "escalated",
						reason: `${verdict.reason}. Then add \`ready-for-agent\` yourself if the factory should go on`,
					});
					await finish({ type: "failed" });
					return `#${ticket} needs a person: ${verdict.reason}`;
				}
				await explain(
					`${author} did not deliver a usable change: ${verdict.reason}`,
				);
				await finish({ type: "failed" });
				return `The run for #${ticket} was rejected: ${verdict.reason}`;
			case "reviewed":
			case "adjudicated":
				throw Error(`${runId} answered another task`);
			case "infrastructure-failure":
				await explain(`${author} ended without a result: ${verdict.reason}`);
				await finish({ type: "released" });
				return `The run for #${ticket} failed: ${verdict.reason}`;
		}
	}

	return { handle, publish };
}
