import { createHash } from "node:crypto";
import {
	type Adjudication,
	adjudicationsAbout,
	type Contested,
	countingReviews,
	decisionOn,
	type Review,
	type ticketOrchestrator,
	withoutDismissed,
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
	selectAdjudicator,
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
	decisionsOf,
	type NameOf,
	outcomeOf,
	renderAdjudication,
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
type Decided = Adjudication & { result: NonNullable<Adjudication["result"]> };
const isDecided = (adjudication: Adjudication): adjudication is Decided =>
	adjudication.result !== undefined;

type Known = Awaited<ReturnType<ReturnType<typeof ticketOrchestrator>["read"]>>;

/** What was said about the change since it was opened, for a prompt. */
export const storyOf = ({
	answers,
	adjudications,
}: Pick<Known, "answers" | "adjudications">) => ({
	corrections: answers.flatMap(({ correction }) => correction ?? []),
	disputes: answers.flatMap(({ disputes }) => disputes),
	decisions: adjudications.flatMap(({ findings, result }) =>
		findings.flatMap(({ agent, path, line, problem }, index) => {
			const found = result?.decisions[index];
			const place = { path, ...(line !== undefined && { line }) };
			return found ? [{ agent, ...place, problem, ...found }] : [];
		}),
	),
});

/** What a review found, without what an uninvolved agent dismissed. */
const openFindings = (
	review: Review,
	adjudications: Adjudication[],
): NumberedFinding[] =>
	(withoutDismissed(review, adjudications).result?.findings ?? []).map(
		(finding) => {
			const found = decisionOn(adjudications, review, finding);
			const upheld = found?.decision === "upheld" && { upheld: found.reason };
			return { agent: review.agent, ...finding, ...upheld };
		},
	);

/**
 * What reviewers found in a commit, in the order that gives each its number.
 * Answers refer to these numbers, so nothing else may decide the order. Reviews
 * by words that changed since do not count.
 */
export const findingsOf = (
	{
		reviews,
		adjudications,
		authorizedContent,
	}: Pick<Known, "reviews" | "adjudications" | "authorizedContent">,
	head: string,
): NumberedFinding[] =>
	countingReviews({ head, content: authorizedContent, reviews })
		.flatMap((review) => openFindings(review, adjudications))
		.sort(bySeverity);

/** Findings as their reviews have them, in the order that gives their numbers. */
const inFull = (settles: Contested[], reviews: Done[]): NumberedFinding[] =>
	settles.map(({ agent, severity, path, line, problem }) => {
		const finding = reviews
			.find((review) => review.agent === agent)
			?.result.findings.find(
				(found) =>
					found.severity === severity &&
					found.path === path &&
					found.line === line &&
					found.problem === problem,
			);
		if (!finding) throw Error(`The review by ${agent} lacks a finding`);
		return { agent, ...finding };
	});
/** More would not fit into what an agent reads. */
const mostToSettle = 10;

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
	const { config, team, required, factory, pulls, assemble, times, nameOf } =
		options;

	/** Puts what agents said about a change beside it, once. */
	async function show(
		pullRequest: number,
		reviews: Done[],
		adjudications: Decided[],
	) {
		const texts = [
			...reviews.map(({ agent, head, runId, result }) => ({
				head,
				key: runId,
				text: renderReview({ agent, head, ...result }, nameOf),
			})),
			...adjudications.map((adjudication) => ({
				head: adjudication.head,
				key: adjudication.runId,
				text: renderAdjudication(adjudication, nameOf),
			})),
		];
		for (const said of texts)
			await options.reviews?.publish({ pullRequest, ...said });
	}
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

	/** Who settles what the author and the reviewers cannot agree on now. */
	function adjudicatorFor({ deadlock, workers, reviews }: Known): {
		agent?: string | undefined;
		/** Why nobody does, if there is something to settle. */
		unsettled?: string;
	} {
		if (!deadlock.length) return {};
		// Whether a safeguard is needed is not for another agent to decide.
		const isForPerson = deadlock.some(({ agent }) => {
			const reviewer = team.find(({ id }) => id === agent);
			return !reviewer || reviewer.capabilities.includes("security");
		});
		if (deadlock.some(({ severity }) => severity === "critical"))
			return {
				unsettled:
					"It is about a critical finding, and only a person can decide about that",
			};
		if (deadlock.length > mostToSettle)
			return {
				unsettled: `It is about more than ${mostToSettle} findings, which is too much for one agent`,
			};
		if (isForPerson)
			return {
				unsettled:
					"It is about a finding of the security review, or of an agent that left the team, and only a person can decide about that",
			};
		const agent = selectAdjudicator({
			team,
			involved: [...workers, ...reviews.map(({ agent }) => agent)],
			paths: deadlock.map(({ path }) => path),
		});
		return agent === undefined
			? {
					unsettled:
						"Nobody else on the team can settle it, because every agent that reviews has worked on this change or reviewed it",
				}
			: { agent };
	}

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
		known: Known,
	): Promise<string> {
		const { answers } = known;
		/** Tells this decision from an earlier one on the same commit. */
		const entry = entryOf(known);
		const adjudications = adjudicationsAbout(done, known.adjudications).filter(
			isDecided,
		);
		const { unsettled } = adjudicatorFor(known);
		const { reviews } = options;
		if (!reviews) throw Error("No App for reviews is configured");
		const blocking = done.flatMap((review) =>
			openFindings(review, adjudications).filter(isBlocking),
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
		await show(pullRequest, done, adjudications);
		// Names the evidence, so that a repetition is recognized as one.
		const evidence = `review:${createHash("sha256")
			.update(
				JSON.stringify([
					[...done, ...adjudications].map(({ runId }) => runId).sort(),
					reasons,
				]),
			)
			.digest("hex")
			.slice(0, 16)}`;
		await reviews.check({
			head,
			name: "review",
			evidence,
			decidedAt: [
				...[...done, ...adjudications].map(({ result }) => result.at),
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
				...adjudications.map(
					({ agent, result }) =>
						`- **${nameOf(agent)}**, who had no part in this change, decided about a dispute: ${decisionsOf(result.decisions)}`,
				),
				...(unsettled
					? ["", `A person has to settle a dispute. ${unsettled}.`]
					: []),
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
			unsettled,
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
			conclude(ticket, change, checks, plan, done, known)
		);
	}

	/** Reviews that count: of this commit, by the words that are approved now. */
	const finished = (
		reviews: Review[],
		head: string,
		content: string | undefined,
		workers: string[],
	) => countingReviews({ head, content, workers, reviews }).filter(isDone);

	/** Starts the reviews a commit still lacks, or decides if it lacks none. */
	async function begin(
		ticket: number,
		runId: string,
	): Promise<{ handoff?: Handoff; note: string }> {
		const known = await factory.read(ticket);
		const { record, workers, reviews, authorizedContent } = known;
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
		if (missing.length)
			return startRuns(ticket, runId, known, change, plan, {
				task: "review",
				agents: missing,
			});
		const { agent } = adjudicatorFor(known);
		if (agent !== undefined)
			return startRuns(ticket, runId, known, change, plan, {
				task: "adjudicate",
				agents: [agent],
				settles: known.deadlock,
				findings: inFull(known.deadlock, done),
			});
		return { note: await decide(known, ticket, change, plan, done) };
	}

	/** Claims runs that judge a commit, and describes them. */
	async function startRuns(
		ticket: number,
		runId: string,
		known: Known,
		change: { head: string; title: string; body: string },
		plan: Plan,
		work: { agents: string[] } & (
			| { task: "review"; settles?: undefined; findings?: undefined }
			| {
					task: "adjudicate";
					settles: Contested[];
					findings: NumberedFinding[];
			  }
		),
	): Promise<{ handoff?: Handoff; note: string }> {
		const { head } = change;
		const { task, agents, settles, findings } = work;
		const claim = await factory.claimReviews({
			ticket,
			head,
			runs: agents.map((agent) => ({
				runId: reviewRunId(runId, agent),
				agent,
			})),
			...(settles && { settles }),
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
						task,
						ticket: { number: ticket, title, body, contentDigest },
						change: {
							against,
							title: change.title,
							body: change.body,
							...(findings && { findings }),
							...storyOf(known),
						},
					},
					run: { runId, base: head, canEdit: false },
				}),
			);
			await factory.describe(
				ticket,
				handed.map((run) => describeRun(config, run)),
			);
			const names = runs.map((r) => r.agent).join(", ");
			return {
				handoff: { version: 1, runs: handed },
				note: settles
					? `A dispute about #${ticket} goes to ${names}`
					: `#${ticket} is reviewed by ${names}`,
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

	/** Checks that a run decided about every finding it was asked about, once. */
	function adjudicationFrom(known: Known, runId: string, verdict: Verdict) {
		if (verdict.status !== "adjudicated") return undefined;
		const { summary, decisions } = verdict;
		// Nothing is asked any more if the words of the ticket changed meanwhile.
		const asked = known.adjudications.find(
			(adjudication) => adjudication.runId === runId,
		);
		const inOrder = (asked?.findings ?? []).flatMap((_, index) =>
			decisions
				.filter(({ finding }) => finding === index + 1)
				.map(({ decision, reason }) => ({ decision, reason })),
		);
		return inOrder.length &&
			inOrder.length === asked?.findings.length &&
			inOrder.length === decisions.length &&
			new Set(decisions.map(({ finding }) => finding)).size === inOrder.length
			? { summary, decisions: inOrder }
			: undefined;
	}

	/** Records what trusted checks made of the reviews, and goes on from there. */
	async function end({ runs }: Handoff, verdicts: Verdict[]): Promise<string> {
		const notes: string[] = [];
		const [{ request: first } = {}] = runs;
		if (!first) throw Error("A request needs a run");
		const { ticket } = first;
		const before = await factory.read(ticket);
		for (const [index, { request }] of runs.entries()) {
			const verdict = verdicts[index];
			if (!verdict) throw Error(`No verdict for ${request.runId}`);
			const { settlement } = verdict;
			const adjudication = adjudicationFrom(before, request.runId, verdict);
			const useless =
				verdict.status === "adjudicated" && !adjudication
					? "It did not decide about each finding once, or its decision is not wanted any more"
					: "reason" in verdict
						? verdict.reason
						: undefined;
			await factory.finishReview({
				ticket,
				runId: request.runId,
				usage: settlement.usage,
				...(settlement.estimated && { estimated: true }),
				...(useless !== undefined && { detail: useless }),
				outcome:
					verdict.status === "reviewed" ||
					adjudication ||
					verdict.status === "infrastructure-failure"
						? settlement.outcome
						: "rejected",
				...(verdict.status === "reviewed" && {
					result: { summary: verdict.summary, findings: verdict.findings },
				}),
				...(adjudication && { adjudication }),
			});
			notes.push(
				adjudication
					? `${request.agent} decided about a dispute on #${ticket}: ${decisionsOf(adjudication.decisions)}`
					: verdict.status === "reviewed"
						? `${request.agent} reviewed #${ticket}`
						: `${request.agent} did not ${request.task} #${ticket}: ${useless ?? verdict.status}`,
			);
		}
		const known = await factory.read(ticket);
		const { record, workers, reviews, authorizedContent } = known;
		// People should see a finding even if nothing comes of the other reviews.
		const ended = new Set(runs.map(({ request }) => request.runId));
		if (record?.pullRequest !== undefined)
			await show(
				record.pullRequest,
				reviews.filter(isDone).filter(({ runId }) => ended.has(runId)),
				known.adjudications
					.filter(isDecided)
					.filter(({ runId }) => ended.has(runId)),
			);
		if (record?.state !== "in-review") return notes.join("\n");
		const change = await subject(record);
		if (!change) {
			// A review of the old commit says nothing about the new one.
			await factory.sync(ticket);
			return [...notes, `#${ticket} has a new commit`].join("\n");
		}
		const plan = await planFor(change.head, known);
		const done = finished(reviews, change.head, authorizedContent, workers);
		if (
			missingFrom(plan, done).length ||
			adjudicatorFor(known).agent !== undefined
		) {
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
