import { createHash } from "node:crypto";
import type {
	Answer,
	Review,
	ticketOrchestrator,
} from "../../claims/src/index.js";
import type { ProjectConfig } from "../../config/src/index.js";
import type { ProjectCheck } from "../../contracts/src/index.js";
import { bySeverity, isBlocking } from "../../execution/src/index.js";
import type { NumberedFinding } from "../../instructions/src/index.js";
import type { TicketRecord } from "../../lifecycle/src/index.js";
import { assessChange } from "../../policy/src/index.js";
import { canDo } from "../../registry/src/index.js";
import {
	type Candidate,
	type ChangeOverview,
	selectReviewers,
} from "../../routing/src/index.js";
import { HeldBack } from "../../switches/src/index.js";
import type { Verdict } from "../../validation/src/index.js";
import { type ChecksVerdict, canStillWait, judgeChecks } from "./gate.js";
import {
	type Assemble,
	describeRun,
	type Handoff,
	handRun,
	messageOf,
	nothingUsed,
	reviewRunId,
	type Times,
} from "./handoff.js";
import {
	code,
	counted,
	type NameOf,
	outcomeOf,
	renderReview,
} from "./texts.js";

/** The change under review, as the Git host has it. */
export type ChangeReader = {
	read(
		pullRequest: number,
	): Promise<{ head: string; open: boolean; title: string; body: string }>;
	difference(head: string): Promise<ChangeOverview & { against: string }>;
};

/** Shows reviews and decisions, as an identity that writes no code. */
export type ReviewPublisher = {
	publish(input: {
		pullRequest: number;
		head: string;
		key: string;
		text: string;
	}): Promise<void>;
	check(input: {
		head: string;
		name: string;
		evidence: string;
		decidedAt: string;
		conclusion: "success" | "failure" | "action_required";
		title: string;
		summary: string;
	}): Promise<void>;
	/** What the project's own checks say about a commit. */
	checks(
		head: string,
		/** `explain` adds why each failed check failed, as far as that is known. */
		options?: { isNew?: boolean; explain?: boolean },
	): Promise<ProjectCheck[]>;
	/** The evidence of every decision under a name, oldest first. */
	evidence(head: string, name: string): Promise<string[]>;
	/** When a commit reached the Git host. Infinity when nobody knows. */
	pushedAt(head: string): Promise<number>;
	/** Whether checks wait until a person lets them run. */
	isHeldBack(head: string): Promise<boolean>;
	/** Who with write access approved this commit or asks for changes. */
	people(
		pullRequest: number,
		head: string,
	): Promise<{ approvedBy?: string | undefined; objections: string[] }>;
};

type Done = Review & { result: NonNullable<Review["result"]> };
const isDone = (review: Review): review is Done => review.result !== undefined;

/** The lead agent's words since the pull request was opened, for a prompt. */
export const storyOf = (answers: Answer[]) => ({
	corrections: answers.flatMap(({ correction }) => correction ?? []),
	disputes: answers.flatMap(({ disputes }) => disputes),
});

/**
 * What reviewers found in a commit, in the order that gives each its number.
 * Answers refer to these numbers, so nothing else may decide the order. Reviews
 * by words that changed since do not count.
 */
export const findingsOf = (
	reviews: Review[],
	head: string,
	content: string | undefined,
): NumberedFinding[] =>
	reviews
		.filter(isDone)
		.filter(
			(review) =>
				review.head === head && review.content === content && !review.answered,
		)
		.flatMap(({ agent, result }) =>
			result.findings.map((finding) => ({ agent, ...finding })),
		)
		.sort(bySeverity);

/** The trusted steps around reviews of one commit. */
export function reviewSteps(options: {
	config: ProjectConfig;
	team: Candidate[];
	/** Agents that review every change. */
	required: string[];
	factory: ReturnType<typeof ticketOrchestrator>;
	pulls: ChangeReader;
	/** Nothing when the project named no App for reviews. */
	reviews: ReviewPublisher | undefined;
	assemble: Assemble;
	times: Times;
	nameOf: NameOf;
}) {
	type Known = Awaited<ReturnType<typeof factory.read>>;
	const { config, team, required, factory, pulls, assemble, times, nameOf } =
		options;

	const render = ({ agent, head, result }: Done) =>
		renderReview({ agent, head, ...result }, nameOf);
	const escalate = (ticket: number, id: string, reason: string) =>
		factory.record(ticket, { id, type: "escalated", reason });

	/** Who has to review a commit, going by what it changes and who wrote it. */
	async function planFor(
		head: string,
		{ workers, reviews, authorizedContent }: Known,
	) {
		const change = await pulls.difference(head);
		const plan = selectReviewers({ config, team, required, workers, change });
		// Whoever found what is disputed looks again, whatever the rules say now.
		for (const { agent, ...review } of reviews) {
			if (
				review.head !== head ||
				review.content !== authorizedContent ||
				!review.answered
			)
				continue;
			const reason = "judges what the lead agent disputes";
			const chosen = plan.reviewers.find((other) => other.agent === agent);
			const member = team.find(({ id }) => id === agent);
			if (chosen) chosen.reasons.push(reason);
			else if (member && canDo(member, "review") && !workers.includes(agent))
				plan.reviewers.push({ agent, reasons: [reason] });
			else
				plan.uncovered.push({
					capability: agent,
					reason: "its finding is disputed, and it left the team",
				});
		}
		return { change, ...plan };
	}
	/** Tells decisions on the same commit apart, however often it comes back. */
	const entryOf = ({ record }: Known) => record?.handled.length ?? 0;
	type Plan = Awaited<ReturnType<typeof planFor>>;
	const missingFrom = ({ reviewers }: Plan, done: Done[]) =>
		reviewers
			.map(({ agent }) => agent)
			.filter((id) => !done.some(({ agent }) => agent === id));

	/** Compares what is recorded with the pull request, which can move on. */
	async function subject(record: TicketRecord) {
		const { pullRequest, head } = record;
		if (pullRequest === undefined || head === undefined) return undefined;
		const pull = await pulls.read(pullRequest);
		return pull.open && pull.head === head
			? { ...pull, pullRequest, head }
			: undefined;
	}

	/** Decides once every reviewer has answered for this commit. */
	async function conclude(
		ticket: number,
		{ pullRequest, head }: { pullRequest: number; head: string },
		checks: ChecksVerdict,
		{ change, reviewers, uncovered }: Plan,
		done: Done[],
		answers: Answer[],
		/** Tells this decision from an earlier one on the same commit. */
		entry: number,
	): Promise<string> {
		const { reviews } = options;
		if (!reviews) throw Error("No App for reviews is configured");
		const blocking = done.flatMap(({ result }) =>
			result.findings.filter(isBlocking),
		);
		const isApproved = blocking.length === 0;
		const { approvedBy, objections } = await reviews.people(pullRequest, head);
		const { paths, complete } = change;
		const reasons = [
			...uncovered.map(
				({ capability, reason }) =>
					`Nobody else on the team knows about **${capability}**: ${reason}`,
			),
			...(paths.length
				? assessChange(config, paths).reasons.map(
						({ path, category }) => `${code(path)} is protected: ${category}`,
					)
				: ["The pull request changes nothing"]),
			// A list that is not complete can hide a protected file.
			...(complete ? [] : ["GitHub did not list every changed file"]),
			...(checks.state === "none"
				? ["The project ran no checks on this commit"]
				: []),
			...checks.skipped.map(
				(name) => `The required check ${code(name)} was skipped`,
			),
			...objections.map((login) => `${login} asked for changes`),
		];
		for (const review of done)
			await reviews.publish({
				pullRequest,
				head,
				key: review.runId,
				text: render(review),
			});
		// Names the evidence, so that a repetition is recognized as one.
		const evidence = `review:${createHash("sha256")
			.update(JSON.stringify([done.map(({ runId }) => runId).sort(), reasons]))
			.digest("hex")
			.slice(0, 16)}`;
		await reviews.check({
			head,
			name: "review",
			evidence,
			decidedAt: [
				...done.map(({ result }) => result.at),
				...answers.filter((a) => a.head === head).map(({ at }) => at),
			]
				.sort()
				.at(-1) as string,
			conclusion: isApproved ? "success" : "failure",
			title: isApproved
				? "Nothing has to be fixed"
				: `${counted(blocking.length, "problem")} to fix before merging`,
			summary: [
				`Agents who did not write pull request ${pullRequest} reviewed it:`,
				"",
				...done.map(({ agent, result }) => {
					const reasons = reviewers.find((reviewer) => reviewer.agent === agent)
						?.reasons ?? ["chosen before the team or its settings changed"];
					return `- **${nameOf(agent)}** ${outcomeOf(result.findings)} (${reasons.join("; ")})`;
				}),
				...(reasons.length
					? [
							"",
							"A human has to approve this commit:",
							...reasons.map((reason) => `- ${reason}`),
						]
					: []),
			].join("\n"),
		});
		const { kind } = await factory.review({
			ticket,
			id: `${evidence}:${entry}`,
			head,
			verdict: isApproved ? "approved" : "changes-requested",
			humanApprovalRequired: reasons.length > 0,
		});
		// It may have been approved while the reviews were still running.
		if (kind === "applied" && isApproved && approvedBy && reasons.length)
			await factory.sync(ticket);
		return `Review of #${ticket}: ${isApproved ? "no blocking findings" : "changes requested"} (${kind})`;
	}

	/**
	 * Decides about a commit from its checks alone, where they allow it. A
	 * failure goes back to the lead before anybody spends time on a review.
	 */
	async function decideByChecks(
		ticket: number,
		head: string,
		checks: ChecksVerdict,
		entry: number,
	): Promise<string | undefined> {
		switch (checks.state) {
			case "failed": {
				const { kind } = await factory.review({
					ticket,
					id: `checks:${checks.evidence}:${entry}`,
					head,
					verdict: "changes-requested",
					humanApprovalRequired: false,
					failedChecks: checks.failed.map(({ name }) => name),
				});
				return `Checks of #${ticket} failed: ${checks.failed.map(({ name }) => name).join(", ")} (${kind})`;
			}
			case "pending":
			case "incomplete": {
				if (await canStillWait(factory, ticket, head, checks.state))
					return `#${ticket} waits for the project's checks`;
				const reason =
					checks.state === "pending"
						? "The project's checks have been running for more than a day"
						: `Checks of the project gave no result: ${checks.incomplete.join(", ")}. Run them again, or change \`checks.required\``;
				await escalate(ticket, `checks:${checks.state}:${entry}`, reason);
				return `#${ticket}: ${reason}`;
			}
			default:
				return undefined;
		}
	}

	/** Decides about a commit once its checks and all reviews are in. */
	async function decide(
		known: Known,
		ticket: number,
		change: { pullRequest: number; head: string },
		plan: Plan,
		done: Done[],
	) {
		if (!options.reviews) throw Error("No App for reviews is configured");
		// The checks can have run again while the agents were reading.
		const checks = judgeChecks(
			config,
			await options.reviews.checks(change.head),
		);
		const entry = entryOf(known);
		return (
			(await decideByChecks(ticket, change.head, checks, entry)) ??
			conclude(ticket, change, checks, plan, done, known.answers, entry)
		);
	}

	/** Reviews that count: of this commit, by the words that are approved now. */
	const finished = (
		reviews: Review[],
		head: string,
		content: string | undefined,
		workers: string[],
	) =>
		reviews.filter(
			(review): review is Done =>
				review.head === head &&
				review.content === content &&
				isDone(review) &&
				!review.answered &&
				!workers.includes(review.agent),
		);

	/** Starts the reviews a commit still lacks, or decides if it lacks none. */
	async function begin(
		ticket: number,
		runId: string,
	): Promise<{ handoff?: Handoff; note: string }> {
		const known = await factory.read(ticket);
		const { record, workers, reviews, answers, authorizedContent } = known;
		const change = record && (await subject(record));
		if (!change) {
			await factory.sync(ticket);
			return { note: `The pull request for #${ticket} changed meanwhile` };
		}
		const { head } = change;
		if (!options.reviews) {
			const reason =
				"Reviews need an App of their own. Name it as identities.review";
			await escalate(ticket, `no-review-app:${runId}`, reason);
			return { note: `#${ticket}: ${reason}` };
		}
		const checks = judgeChecks(
			config,
			await options.reviews.checks(head, { isNew: true }),
		);
		const early = await decideByChecks(ticket, head, checks, entryOf(known));
		if (early !== undefined) return { note: early };
		const plan = await planFor(head, known);
		const { paths, complete } = plan.change;
		if (!paths.length && complete) {
			const reason = "The pull request changes nothing any more";
			await escalate(ticket, `nothing-changed:${runId}`, reason);
			return { note: `#${ticket}: ${reason}` };
		}
		if (!plan.independent) {
			const reason = "Nobody on the team can review this independently";
			await escalate(ticket, `no-reviewer:${head}`, reason);
			return { note: `#${ticket}: ${reason}` };
		}
		const done = finished(reviews, head, authorizedContent, workers);
		const missing = missingFrom(plan, done);
		if (!missing.length)
			return {
				note: await decide(known, ticket, change, plan, done),
			};

		const claim = await factory.claimReviews({
			ticket,
			head,
			runs: missing.map((agent) => ({
				runId: reviewRunId(runId, agent),
				agent,
			})),
			atMost: { runtimeSeconds: times.runtimeSeconds },
			holdSeconds: times.holdSeconds,
		});
		if (!claim.claimed)
			return { note: `#${ticket} is not reviewed now: ${claim.reason}` };
		const { title, body, contentDigest, runs } = claim;
		try {
			const { against } = plan.change;
			const handed = runs.map(({ runId, agent, limits }) =>
				handRun({
					config,
					assemble,
					times,
					limits,
					task: {
						agent,
						task: "review",
						ticket: { number: ticket, title, body, contentDigest },
						change: {
							against,
							title: change.title,
							body: change.body,
							...storyOf(answers),
						},
					},
					run: { runId, base: head, canEdit: false },
				}),
			);
			await factory.describe(
				ticket,
				handed.map((run) => describeRun(config, run)),
			);
			return {
				handoff: { version: 1, runs: handed },
				note: `#${ticket} is reviewed by ${runs.map((r) => r.agent).join(", ")}`,
			};
		} catch (error) {
			// Nothing ran, so the ticket must not wait until the claims expire.
			for (const { runId } of runs)
				await factory.finishReview({
					ticket,
					runId,
					usage: nothingUsed,
					detail: messageOf(error),
					outcome: "infrastructure-failure",
					stoppedBy: error instanceof HeldBack ? error : undefined,
				});
			throw error;
		}
	}

	/** Records what trusted checks made of the reviews, and goes on from there. */
	async function end({ runs }: Handoff, verdicts: Verdict[]): Promise<string> {
		const notes: string[] = [];
		let ticket = 0;
		for (const [index, { request }] of runs.entries()) {
			const verdict = verdicts[index];
			if (!verdict) throw Error(`No verdict for ${request.runId}`);
			ticket = request.ticket;
			const { settlement } = verdict;
			await factory.finishReview({
				ticket,
				runId: request.runId,
				usage: settlement.usage,
				...(settlement.estimated && { estimated: true }),
				...("reason" in verdict && { detail: verdict.reason }),
				outcome:
					verdict.status === "reviewed" ||
					verdict.status === "infrastructure-failure"
						? settlement.outcome
						: "rejected",
				...(verdict.status === "reviewed" && {
					result: { summary: verdict.summary, findings: verdict.findings },
				}),
			});
			notes.push(
				verdict.status === "reviewed"
					? `${request.agent} reviewed #${ticket}`
					: `${request.agent} did not review #${ticket}: ${"reason" in verdict ? verdict.reason : verdict.status}`,
			);
		}
		const known = await factory.read(ticket);
		const { record, workers, reviews, authorizedContent } = known;
		// People should see a finding even if nothing comes of the other reviews.
		const ended = new Set(runs.map(({ request }) => request.runId));
		if (record?.pullRequest !== undefined)
			for (const review of reviews)
				if (ended.has(review.runId) && isDone(review))
					await options.reviews?.publish({
						pullRequest: record.pullRequest,
						head: review.head,
						key: review.runId,
						text: render(review),
					});
		if (record?.state !== "in-review") return notes.join("\n");
		const change = await subject(record);
		if (!change) {
			// A review of the old commit says nothing about the new one.
			await factory.sync(ticket);
			return [...notes, `#${ticket} has a new commit`].join("\n");
		}
		const plan = await planFor(change.head, known);
		const done = finished(reviews, change.head, authorizedContent, workers);
		if (missingFrom(plan, done).length) {
			await factory.resume(ticket);
			return notes.join("\n");
		}
		notes.push(await decide(known, ticket, change, plan, done));
		return notes.join("\n");
	}

	/** The checks of the project that failed on a commit. */
	const failuresOn = async (head: string) =>
		options.reviews
			? judgeChecks(
					config,
					await options.reviews.checks(head, { explain: true }),
				).failed
			: [];

	return { begin, end, subject, failuresOn };
}
