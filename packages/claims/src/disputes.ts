import {
	type Ledger,
	rejectAttempt,
	ticketUsage,
} from "../../budget/src/index.js";
import type { ProjectConfig } from "../../config/src/index.js";
import {
	type Decision,
	type Finding,
	isBlocking,
} from "../../execution/src/index.js";
import type {
	Adjudication,
	Answer,
	Review,
	TicketDocument,
} from "./documents.js";

/**
 * A blocking finding that its author disputes and its reviewer repeats. Agent,
 * words and place together say which one it is, on one commit.
 */
export type Contested = Adjudication["findings"][number];

/** Reviews that decide about a commit, going by the words approved now. */
export const countingReviews = ({
	head,
	content,
	workers = [],
	reviews = [],
}: {
	head: string | undefined;
	content: string | undefined;
	workers?: string[] | undefined;
	reviews?: Review[] | undefined;
}) =>
	reviews.filter(
		(review) =>
			review.head === head &&
			review.content === content &&
			!review.answered &&
			!workers.includes(review.agent),
	);
const reviewsFor = (
	{ authorized, workers, reviews }: TicketDocument,
	head: string,
) => countingReviews({ head, content: authorized?.content, workers, reviews });

type Disputed = Answer["disputes"][number];
/** Enough to count a round: the reviewer names a file again. */
const isSameFile = (dispute: Disputed, finding: Finding) =>
	dispute.path === finding.path;
/**
 * What a decision needs, because it can set a finding aside. A new finding in
 * the same file has to go to the author first.
 */
const isSameFinding = (dispute: Disputed, finding: Finding) =>
	isSameFile(dispute, finding) &&
	(dispute.problem === finding.problem ||
		(dispute.line !== undefined && dispute.line === finding.line));

/** Blocking findings on a commit that answer to a dispute of its author. */
function repeatedOn(
	head: string,
	answers: Answer[],
	reviews: Review[],
	isSame: typeof isSameFinding,
): Contested[] {
	const disputes = answers
		.filter((answer) => answer.head === head && !answer.outcome)
		.flatMap(({ disputes }) => disputes.filter(isBlocking));
	return reviews
		.filter((review) => review.head === head && !review.answered)
		.flatMap(({ agent, result }) =>
			(result?.findings ?? [])
				.filter(
					(finding) =>
						isBlocking(finding) &&
						disputes.some(
							(dispute) => dispute.agent === agent && isSame(dispute, finding),
						),
				)
				.map(({ severity, path, line, problem }) => ({
					agent,
					severity,
					path,
					...(line !== undefined && { line }),
					problem,
				})),
		);
}
/** Each finding once, also when a review names it twice. */
const contestedOn = (head: string, answers: Answer[], reviews: Review[]) => [
	...new Map(
		repeatedOn(head, answers, reviews, isSameFinding).map((finding) => [
			JSON.stringify(finding),
			finding,
		]),
	).values(),
];

/** Finds disputes in which a reviewer insists on a place that it named before. */
const withInsistence = (answers: Answer[], reviews: Review[], head: string) =>
	answers.map((answer) =>
		repeatedOn(head, [answer], reviews, isSameFile).length
			? { ...answer, outcome: "unresolved" as const }
			: answer,
	);
const isUnresolved = ({ outcome }: Answer) => outcome === "unresolved";
const isSettled = ({ outcome }: Answer) => outcome === "settled";

/** What an uninvolved agent decided about exactly this finding of a review. */
export function decisionOn(
	adjudications: Adjudication[],
	{ agent, head, content }: Pick<Review, "agent" | "head" | "content">,
	finding: Pick<Finding, "severity" | "path" | "line" | "problem">,
): Decision | undefined {
	for (const { findings, result, ...about } of adjudications) {
		if (about.head !== head || about.content !== content) continue;
		const index = findings.findIndex(
			(other) =>
				other.agent === agent &&
				other.severity === finding.severity &&
				other.path === finding.path &&
				other.line === finding.line &&
				other.problem === finding.problem,
		);
		const decision = result?.decisions[index];
		if (decision) return decision;
	}
	return undefined;
}

/** A review without the findings that an uninvolved agent dismissed. */
export const withoutDismissed = (
	review: Review,
	adjudications: Adjudication[],
): Review =>
	review.result
		? {
				...review,
				result: {
					...review.result,
					findings: review.result.findings.filter(
						(finding) =>
							decisionOn(adjudications, review, finding)?.decision !==
							"dismissed",
					),
				},
			}
		: review;

/** Those that decided about something these reviews found. */
export const adjudicationsAbout = (
	reviews: Review[],
	adjudications: Adjudication[],
) =>
	adjudications.filter((adjudication) =>
		reviews.some((review) =>
			review.result?.findings.some((finding) =>
				decisionOn([adjudication], review, finding),
			),
		),
	);

/**
 * Decisions that count: none where the project does not want them, and none that
 * went by words of the ticket that changed since.
 */
export const adjudicationsThatCount = (
	{ adjudication }: Pick<ProjectConfig, "adjudication">,
	{ adjudications = [], authorized }: TicketDocument,
) =>
	adjudication
		? adjudications.filter(({ content }) => content === authorized?.content)
		: [];

/**
 * The findings for which an uninvolved agent may be asked now: disputed ones
 * that would send the ticket to a person. So a decision is paid for only where
 * it can change something, and only once until a person took over. Whether an
 * agent may decide about them at all is for the caller, who knows the team.
 */
export function deadlockOf(
	config: ProjectConfig,
	document: TicketDocument,
	ledger: Ledger,
): Contested[] {
	const { record, answers = [], reviews = [], delivered } = document;
	const { head, ticket } = record;
	if (!config.adjudication || record.state !== "in-review" || !head) return [];
	const counting = reviewsFor(document, head);
	const contested = contestedOn(head, answers, counting);
	const adjudications = adjudicationsThatCount(config, document);
	if (
		!contested.length ||
		answers.some(isSettled) ||
		adjudicationsAbout(counting, adjudications).length
	)
		return [];
	const { attempts } = ticketUsage(
		delivered ? rejectAttempt(ledger, delivered.runId) : ledger,
		ticket,
	);
	const { maxAttempts, maxDisagreementRounds: most } = config.budgets;
	if (attempts >= maxAttempts) {
		// Anything else to correct would need an attempt that nobody has.
		const isAll = counting.every(({ agent, result }) =>
			result?.findings
				.filter(isBlocking)
				.every(({ severity, path, line, problem }) =>
					contested.some(
						(other) =>
							other.agent === agent &&
							other.severity === severity &&
							other.path === path &&
							other.line === line &&
							other.problem === problem,
					),
				),
		);
		return isAll ? contested : [];
	}
	const { length } = withInsistence(answers, reviews, head).filter(
		isUnresolved,
	);
	return most !== undefined && length >= most ? contested : [];
}

/** What a decision on a commit means for the disputes about it. */
export function afterReview(
	config: ProjectConfig,
	document: TicketDocument,
	head: string,
	/** Whether the project's checks decided, and not the reviews. */
	isByChecks: boolean,
): {
	answers: Answer[];
	/** Why a person has to settle a dispute. */
	handover?: string;
} {
	const { answers: before = [], reviews = [] } = document;
	const adjudications = adjudicationsThatCount(config, document);
	const counting = reviewsFor(document, head);
	const contested = contestedOn(head, before, counting);
	const decisions = contested.map(({ agent, ...finding }) =>
		decisionOn(
			adjudications,
			{ agent, head, content: document.authorized?.content ?? "" },
			finding,
		),
	);
	if (
		decisions.length &&
		decisions.every((found) => found && found.decision !== "undecided")
	)
		// From here on, earlier rounds say nothing about the next dispute.
		return {
			answers: before.map((answer) =>
				isUnresolved(answer) || contestedOn(head, [answer], counting).length
					? { ...answer, outcome: "settled" }
					: answer,
			),
		};
	// The change goes back whatever comes of the dispute, which nobody was asked
	// to settle yet. Its next commit gets new reviews.
	if (isByChecks && contested.length && config.adjudication)
		return { answers: before };
	const answers = withInsistence(
		before,
		reviews.map((review) => withoutDismissed(review, adjudications)),
		head,
	);
	const { length: rounds } = answers.filter(isUnresolved);
	const { maxDisagreementRounds: most } = config.budgets;
	if (rounds && before.some(isSettled))
		return {
			answers,
			handover:
				"The lead agent and the reviewers disagree again, although an agent with no part in the change had settled an earlier dispute.",
		};
	if (most === undefined || rounds < most) return { answers };
	const isUndecided = decisions.some(Boolean);
	return {
		answers,
		handover: `The lead agent and the reviewers still disagree after ${rounds} round${rounds === 1 ? "" : "s"}.${isUndecided ? " An agent with no part in the change could not settle it either." : ""}`,
	};
}
