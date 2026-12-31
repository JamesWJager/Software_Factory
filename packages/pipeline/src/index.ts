import type {
	RunResult,
	TicketTracker,
	ticketOrchestrator,
} from "../../claims/src/index.js";
import type { ProjectConfig } from "../../config/src/index.js";
import type { Change } from "../../contracts/src/index.js";
import { nextWork, type TicketRecord } from "../../lifecycle/src/index.js";
import {
	type Candidate,
	routeTicket,
	triageTicket,
} from "../../routing/src/index.js";
import type { Verdict } from "../../validation/src/index.js";
import {
	type Assemble,
	type HandedRun,
	type Handoff,
	handRun,
	nothingUsed,
	type Times,
} from "./handoff.js";
import {
	type ChangeReader,
	type ReviewPublisher,
	reviewSteps,
} from "./review.js";

/** What made the factory start, whoever reported it. */
export type FactoryEvent =
	/** Something may have changed on a ticket. */
	| {
			kind: "ticket";
			ticket: number;
			/** The words that somebody just added the authorizing label to. */
			authorized?: { contentDigest: string; at: Date } | undefined;
	  }
	/** The factory asked itself to do what a ticket needs next. */
	| { kind: "work"; ticket: number }
	/** Time to look for whatever went missing. */
	| { kind: "recover" }
	| { kind: "ignored"; reason: string };

export { type Handoff, handoffSchema } from "./handoff.js";

type Orchestrator = ReturnType<typeof ticketOrchestrator>;
type Publisher = ChangeReader & {
	foreignBranch(record: TicketRecord): Promise<string | undefined>;
	publish(input: {
		record: TicketRecord;
		runId: string;
		change: Change;
		title: string;
		description: string;
	}): Promise<{ pullRequest: number; head: string }>;
};

/** Tasks that have a job. The factory does not start others yet. */
export const runnableTasks: readonly string[] = [
	"triage",
	"implement",
	"review",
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
	reviews: ReviewPublisher | undefined;
	/** Agents that review every change. */
	required: string[];
	assemble: Assemble;
	/** The trusted commit that this process works from. */
	base: string;
	times: Times;
}) {
	const { config, team, factory, tracker, pulls, assemble, base, times } =
		options;
	const review = reviewSteps(options);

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
		const routing = routeTicket(config, team, words);
		if (routing.kind !== "assigned") {
			const reason = "The rules no longer assign an agent to this ticket";
			await factory.record(ticket, {
				id: `unroutable:${runId}`,
				type: "escalated",
				reason,
			});
			return { note: `#${ticket}: ${reason}` };
		}
		const { lead } = routing;
		const claim = await factory.claim({
			ticket,
			runId,
			agent: lead,
			atMost: { runtimeSeconds: times.runtimeSeconds },
			holdSeconds: times.holdSeconds,
		});
		if (!claim.claimed)
			return { note: `#${ticket} was not claimed: ${claim.reason}` };
		const { title, body, contentDigest, limits, record } = claim;
		try {
			if (contentDigest !== words.contentDigest)
				throw Error(`#${ticket} changed while its work was prepared`);
			const run = handRun({
				config,
				assemble,
				times,
				limits,
				task: {
					agent: lead,
					task: "implement",
					ticket: { number: ticket, title, body, contentDigest },
				},
				run: { runId, base: record.head ?? base, canEdit: true },
			});
			return {
				handoff: { version: 1, runs: [run] },
				note: `#${ticket} goes to ${lead}`,
			};
		} catch (error) {
			// Nothing ran, so the ticket must not wait until the claim expires.
			await factory.finish({
				ticket,
				runId,
				usage: nothingUsed,
				result: { type: "released" },
			});
			throw error;
		}
	}

	/**
	 * Ends what an earlier attempt of the same workflow left. GitHub starts
	 * another attempt only when all jobs of the one before have ended.
	 */
	async function endEarlierAttempt(ticket: number, runId: string) {
		const [, workflow, attempt] = /^(.*)-(\d+)$/.exec(runId) ?? [];
		const { ledger } = await factory.read(ticket);
		for (const run of ledger.runs) {
			const [, other, before] = /^(.*)-(\d+)(\.[\w-]+)?$/.exec(run.runId) ?? [];
			if (
				run.ticket !== ticket ||
				run.settled ||
				workflow !== other ||
				Number(before) >= Number(attempt)
			)
				continue;
			const ended = { ticket, runId: run.runId, usage: "unknown" as const };
			if (run.role === "reviewer")
				await factory.finishReview({
					...ended,
					outcome: "infrastructure-failure",
				});
			else await factory.finish({ ...ended, result: { type: "released" } });
		}
	}

	async function work(ticket: number, runId: string) {
		const { record: found } = await factory.read(ticket);
		if (!found) return { note: `#${ticket} is not open here` };
		await endEarlierAttempt(ticket, runId);
		const { record = found } = await factory.read(ticket);
		// The records decide. A message that asks for work can be old or forged.
		const next = nextWork(config, record)?.task;
		if (next === "triage") return { note: await triage(ticket, runId) };
		if (next === "implement") return implement(ticket, runId);
		if (next === "review") return review.begin(ticket, runId);
		return { note: `#${ticket} needs nothing that has a job: ${record.state}` };
	}

	/** Reacts to an event. A handoff in the answer calls for a run of an agent. */
	async function handle(
		event: FactoryEvent,
		runId: string,
	): Promise<{ handoff?: Handoff; note: string }> {
		switch (event.kind) {
			case "ignored":
				return { note: event.reason };
			case "ticket": {
				const { ticket, authorized } = event;
				if (authorized) await factory.authorize({ ticket, ...authorized });
				await factory.sync(ticket);
				return { note: `#${ticket} is up to date` };
			}
			case "work":
				return work(event.ticket, runId);
			case "recover": {
				const { failures } = await factory.recover();
				if (!failures.length) return { note: "All tickets are up to date" };
				throw Error(
					`Some tickets could not be recovered:\n${failures
						.map(({ ticket, message }) => `#${ticket}: ${message}`)
						.join("\n")}`,
				);
			}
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
		return run.request.task === "review"
			? review.end(handoff, verdicts)
			: publishChange(run, verdict);
	}

	/** Publishes only an accepted change of the run that still holds the ticket. */
	async function publishChange(
		{ request: { runId, ticket }, provenance }: HandedRun,
		verdict: Verdict,
	): Promise<string> {
		const { usage, estimated } = verdict.settlement;
		const finish = (result: RunResult) =>
			factory.finish({
				ticket,
				runId,
				usage,
				...(estimated && { estimated }),
				result,
			});
		const explain = (reason: string) =>
			tracker.commentOnce(
				ticket,
				`run-${runId.replace(/[^\w.-]/g, "-")}`,
				reason,
			);

		const { record, authorizedContent } = await factory.read(ticket);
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
		switch (verdict.status) {
			case "accepted": {
				const { change, title, description } = verdict;
				const published = await pulls.publish({
					record,
					runId,
					change,
					title,
					description,
				});
				await finish({
					type: "published",
					...published,
					previous: record.head,
				});
				return `Published #${published.pullRequest} for #${ticket}`;
			}
			case "blocked": {
				const by = await realBlockers(verdict.by);
				if (by.length) {
					await explain(
						`A run found that other work has to come first: ${verdict.reason}`,
					);
					await finish({ type: "blocked", by });
					return `#${ticket} waits for ${by.map((n) => `#${n}`).join(", ")}`;
				}
				await explain(
					"A run said that it has to wait, but named no open ticket.",
				);
				await finish({ type: "failed" });
				return `The run for #${ticket} waits for no open ticket`;
			}
			case "rejected":
				await explain(
					`A run did not deliver a usable change: ${verdict.reason}`,
				);
				await finish({ type: "failed" });
				return `The run for #${ticket} was rejected: ${verdict.reason}`;
			case "reviewed":
				throw Error(`${runId} answered another task`);
			case "infrastructure-failure":
				await explain(`A run ended without a result: ${verdict.reason}`);
				await finish({ type: "released" });
				return `The run for #${ticket} failed: ${verdict.reason}`;
		}
	}

	return { handle, publish };
}
