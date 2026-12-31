import { createHash } from "node:crypto";
import type { Review, ticketOrchestrator } from "../../claims/src/index.js";
import type { ProjectConfig } from "../../config/src/index.js";
import {
	type Finding,
	isBlocking,
	severities,
} from "../../execution/src/index.js";
import type {
	DisputedFinding,
	NumberedFinding,
} from "../../instructions/src/index.js";
import type { TicketRecord } from "../../lifecycle/src/index.js";
import { assessChange } from "../../policy/src/index.js";
import {
	type Candidate,
	type ChangeOverview,
	selectReviewers,
} from "../../routing/src/index.js";
import type { Verdict } from "../../validation/src/index.js";
import {
	type Assemble,
	type Handoff,
	handRun,
	nothingUsed,
	reviewRunId,
	type Times,
} from "./handoff.js";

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
};

type Done = Review & { result: NonNullable<Review["result"]> };
const isDone = (review: Review): review is Done => review.result !== undefined;

const code = (text: string) => `\`${text.replace(/[`\r\n]/g, " ")}\``;

/** GitHub takes no longer texts, and signs that are made harmless grow a bit. */
const longestReview = 50_000;

/** A review as people read it on the pull request, the worst findings first. */
export function renderReview({ agent, head, result }: Done) {
	const { summary, findings } = result;
	const rank = ({ severity }: Finding) => severities.indexOf(severity);
	const parts = [
		`**${agent}** reviewed ${code(head)}: ${findings.length || "no"} finding${findings.length === 1 ? "" : "s"}, ${findings.filter(isBlocking).length} blocking.`,
		summary,
	];
	const sorted = [...findings].sort((a, b) => rank(a) - rank(b));
	for (const [index, finding] of sorted.entries()) {
		const { severity, path, line, problem, evidence, expected } = finding;
		const text = [
			`**${index + 1}. ${severity}** in ${code(line === undefined ? path : `${path}:${line}`)}`,
			problem,
			`Evidence: ${evidence}`,
			`Expected: ${expected}`,
		].join("\n\n");
		if (parts.join("\n\n").length + text.length > longestReview) {
			parts.push(
				`${sorted.length - index} more findings are in the factory's records.`,
			);
			break;
		}
		parts.push(text);
	}
	return parts.join("\n\n");
}

/** The author's side, as people read it on the pull request. */
export const renderDisputes = (disputes: DisputedFinding[]) =>
	[
		"The author does not follow these findings. The reviewers look at them again.",
		...disputes.map(({ agent, path, line, problem, reason }, index) =>
			[
				`**${index + 1}.** ${code(line === undefined ? path : `${path}:${line}`)}, found by **${agent}**`,
				problem,
				`Answer: ${reason}`,
			].join("\n\n"),
		),
	]
		.join("\n\n")
		.slice(0, longestReview);

/**
 * What reviewers found in a commit, in the order that gives each its number.
 * The author's answer refers to these numbers, so nothing else may decide it.
 */
export function findingsOf(reviews: Review[], head: string): NumberedFinding[] {
	const rank = ({ severity }: Finding) => severities.indexOf(severity);
	return reviews
		.filter(isDone)
		.filter((review) => review.head === head && !review.answered)
		.flatMap(({ agent, result }) =>
			result.findings.map((finding) => ({ agent, ...finding })),
		)
		.sort((a, b) => rank(a) - rank(b));
}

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
}) {
	const { config, team, required, factory, pulls, assemble, times } = options;

	const escalate = (ticket: number, id: string, reason: string) =>
		factory.record(ticket, { id, type: "escalated", reason });

	/** Who has to review a commit, going by what it changes and who wrote it. */
	async function planFor(head: string, workers: string[]) {
		const change = await pulls.difference(head);
		return {
			change,
			...selectReviewers({ config, team, required, workers, change }),
		};
	}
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
		{ change, reviewers, uncovered }: Plan,
		done: Done[],
		/** Tells this decision from an earlier one on the same commit. */
		entry: number,
	): Promise<string> {
		const { reviews } = options;
		if (!reviews) throw Error("No App for reviews is configured");
		const blocking = done.flatMap(({ result }) =>
			result.findings.filter(isBlocking),
		);
		const isApproved = blocking.length === 0;
		for (const review of done)
			await reviews.publish({
				pullRequest,
				head,
				key: review.runId,
				text: renderReview(review),
			});
		// Names the evidence, so that a repetition is recognized as one.
		const evidence = `review:${createHash("sha256")
			.update(JSON.stringify(done.map(({ runId }) => runId).sort()))
			.digest("hex")
			.slice(0, 16)}`;
		await reviews.check({
			head,
			name: "review",
			evidence,
			decidedAt: done
				.map(({ result }) => result.at)
				.sort()
				.at(-1) as string,
			conclusion: isApproved ? "success" : "failure",
			title: isApproved
				? "No blocking findings"
				: `${blocking.length} blocking finding${blocking.length === 1 ? "" : "s"}`,
			summary: [
				...reviewers.map(
					({ agent, reasons }) => `- **${agent}**: ${reasons.join("; ")}`,
				),
				...done
					.filter(
						(review) => !reviewers.some(({ agent }) => agent === review.agent),
					)
					.map(
						({ agent }) =>
							`- **${agent}**: chosen before the team or its settings changed`,
					),
				...uncovered.map(
					({ capability, reason }) =>
						`- Nobody else on the team knows about **${capability}**, so a human has to look: ${reason}`,
				),
			].join("\n"),
		});
		const { kind } = await factory.review({
			ticket,
			id: `${evidence}:${entry}`,
			head,
			verdict: isApproved ? "approved" : "changes-requested",
			// A list that is not complete can hide a protected file.
			humanApprovalRequired:
				!change.complete ||
				!change.paths.length ||
				uncovered.length > 0 ||
				assessChange(config, change.paths).approvalRequired,
		});
		return `Review of #${ticket}: ${isApproved ? "no blocking findings" : "changes requested"} (${kind})`;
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
		const { record, workers, reviews, disputes, authorizedContent } =
			await factory.read(ticket);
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
		const plan = await planFor(head, workers);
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
		if (record && !missing.length)
			return {
				note: await conclude(ticket, change, plan, done, record.handled.length),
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
							disputes: disputes.flatMap(({ findings }) => findings),
						},
					},
					run: { runId, base: head, canEdit: false },
				}),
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
					outcome: "infrastructure-failure",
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
		const { record, workers, reviews, authorizedContent } =
			await factory.read(ticket);
		// People should see a finding even if nothing comes of the other reviews.
		const ended = new Set(runs.map(({ request }) => request.runId));
		if (record?.pullRequest !== undefined)
			for (const review of reviews)
				if (ended.has(review.runId) && isDone(review))
					await options.reviews?.publish({
						pullRequest: record.pullRequest,
						head: review.head,
						key: review.runId,
						text: renderReview(review),
					});
		if (record?.state !== "in-review") return notes.join("\n");
		const change = await subject(record);
		if (!change) {
			// A review of the old commit says nothing about the new one.
			await factory.sync(ticket);
			return [...notes, `#${ticket} has a new commit`].join("\n");
		}
		const plan = await planFor(change.head, workers);
		const done = finished(reviews, change.head, authorizedContent, workers);
		if (!missingFrom(plan, done).length)
			notes.push(
				await conclude(ticket, change, plan, done, record.handled.length),
			);
		else await factory.resume(ticket);
		return notes.join("\n");
	}

	return { begin, end, subject };
}
