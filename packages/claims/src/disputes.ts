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

/** Whether two reviews, or a review and a decision, mean the same finding. */
type Identity = Pick<Finding, "severity" | "path" | "line" | "problem">;
export const isSameFinding = (a: Identity, b: Identity) =>
	a.severity === b.severity &&
	a.path === b.path &&
	a.line === b.line &&
	a.problem === b.problem;

const blockingIn = ({ result }: Review) =>
	(result?.findings ?? []).filter(isBlocking);
/** Disputes that nobody has an answer to yet. */
const openDisputes = (head: string, { disputes, ...answer }: Answer) =>
	answer.head === head && !answer.outcome ? disputes.filter(isBlocking) : [];

/** Finds disputes in which a reviewer insists on a file that it named before. */
const withInsistence = (answers: Answer[], reviews: Review[], head: string) =>
	answers.map((answer) =>
		openDisputes(head, answer).some((dispute) =>
			reviews.some(
				(review) =>
					review.agent === dispute.agent &&
					review.head === head &&
					!review.answered &&
					blockingIn(review).some(({ path }) => path === dispute.path),
			),
		)
			? { ...answer, outcome: "unresolved" as const }
			: answer,
	);

/**
 * Blocking findings that the author disputes and the reviewer repeats. A decision
 * can set them aside, so the same file is not enough: a new finding has to go to
 * the author first. The same words are, and so is the line if the commit is the
 * same and the reviewer names nothing else there.
 */
function contestedOn(
	head: string,
	answers: Answer[],
	reviews: Review[],
): Contested[] {
	const isContested = (finding: Finding, { agent }: Review, all: Finding[]) =>
		answers.some((answer) =>
			openDisputes(head, answer).some(
				(dispute) =>
					dispute.agent === agent &&
					dispute.path === finding.path &&
					(dispute.problem === finding.problem ||
						(!answer.correction &&
							dispute.line !== undefined &&
							dispute.line === finding.line &&
							all.filter(
								({ path, line }) =>
									path === finding.path && line === finding.line,
							).length === 1)),
			),
		);
	return reviews.flatMap((review) =>
		blockingIn(review)
			.filter((finding, index, all) => {
				const isFirst =
					all.findIndex((other) => isSameFinding(other, finding)) === index;
				return isFirst && isContested(finding, review, all);
			})
			.map(({ severity, path, line, problem }) => ({
				agent: review.agent,
				severity,
				path,
				...(line !== undefined && { line }),
				problem,
			})),
	);
}

const isUnresolved = ({ outcome }: Answer) => outcome === "unresolved";
/** Whether an agent has decided on this ticket since a person had it last. */
const hasDecided = ({ adjudications = [] }: TicketDocument) =>
	adjudications.some(({ result, forgiven }) => result && !forgiven);

/** What a run decided, in the order of the findings, if it covers each once. */
export function inOrder(
	findings: Contested[],
	decisions: (Decision & { finding: number })[],
): Decision[] | undefined {
	const sorted = [...decisions].sort((a, b) => a.finding - b.finding);
	return sorted.length === findings.length &&
		sorted.every(({ finding }, index) => finding === index + 1)
		? sorted.map(({ decision, reason }) => ({ decision, reason }))
		: undefined;
}

/** What an uninvolved agent decided about exactly this finding of a review. */
export function decisionOn(
	adjudications: Adjudication[],
	{ agent, head, content }: Pick<Review, "agent" | "head" | "content">,
	finding: Identity,
): Decision | undefined {
	for (const { findings, result, ...about } of adjudications) {
		if (about.head !== head || about.content !== content) continue;
		const index = findings.findIndex(
			(other) => other.agent === agent && isSameFinding(other, finding),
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
		hasDecided(document) ||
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
		const isAll = counting.every((review) =>
			blockingIn(review).every((finding) =>
				contested.some(
					(other) =>
						other.agent === review.agent && isSameFinding(other, finding),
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
					? { ...answer, outcome: "forgiven" }
					: answer,
			),
		};
	// Once a person had the ticket, an old answer no longer shortens anything.
	const isUndecided =
		hasDecided(document) &&
		decisions.some((found) => found?.decision === "undecided");
	// The change goes back whatever comes of the dispute, which nobody was asked
	// to settle yet. Its next commit gets new reviews.
	if (isByChecks && contested.length && config.adjudication && !isUndecided)
		return { answers: before };
	const answers = withInsistence(
		before,
		reviews.map((review) => withoutDismissed(review, adjudications)),
		head,
	);
	const { length: rounds } = answers.filter(isUnresolved);
	const { maxDisagreementRounds: most } = config.budgets;
	if (rounds && config.adjudication && !isUndecided && hasDecided(document))
		return {
			answers,
			handover:
				"The lead agent and the reviewers disagree again, although an agent with no part in the change had settled an earlier dispute.",
		};
	if (!isUndecided && (most === undefined || rounds < most)) return { answers };
	return {
		answers,
		handover: `The lead agent and the reviewers still disagree after ${rounds} round${rounds === 1 ? "" : "s"}.${isUndecided ? " An agent with no part in the change could not settle it either." : ""}`,
	};
}
