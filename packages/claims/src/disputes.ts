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
import type { Answer, Review, Ruling, TicketDocument } from "./documents.js";

/** A blocking finding that its reviewer repeats although the author disputes it. */
export type Contested = Ruling["findings"][number];

/** Reviews that decide about the current commit. */
const countingReviews = ({
	record: { head },
	authorized,
	workers = [],
	reviews = [],
}: TicketDocument) =>
	reviews.filter(
		(review) =>
			review.head === head &&
			review.content === authorized?.content &&
			!review.answered &&
			!workers.includes(review.agent),
	);

/** Where a reviewer names a file again whose finding the author disputed. */
function contestedOn(
	head: string | undefined,
	answers: Answer[],
	reviews: Review[],
): Contested[] {
	const disputes = answers
		.filter((answer) => answer.head === head && !answer.outcome)
		.flatMap(({ disputes }) => disputes.filter(isBlocking));
	return reviews
		.filter((review) => review.head === head && !review.answered)
		.flatMap(({ runId, agent, result }) =>
			(result?.findings ?? [])
				.filter(
					(finding) =>
						isBlocking(finding) &&
						disputes.some(
							(dispute) =>
								dispute.agent === agent && dispute.path === finding.path,
						),
				)
				.map(({ severity, path, line, problem }) => ({
					review: runId,
					agent,
					severity,
					path,
					...(line !== undefined && { line }),
					problem,
				})),
		);
}

/** Finds disputes in which a reviewer insists on a place that it named before. */
const withInsistence = (answers: Answer[], reviews: Review[], head: string) =>
	answers.map((answer) =>
		contestedOn(head, [answer], reviews).length
			? { ...answer, outcome: "unresolved" as const }
			: answer,
	);
const isUnresolved = ({ outcome }: Answer) => outcome === "unresolved";
const isSettled = ({ outcome }: Answer) => outcome === "settled";

/** What an uninvolved agent decided about exactly this finding of a review. */
export function decisionOn(
	rulings: Ruling[],
	review: string,
	{ path, line, problem }: Pick<Finding, "path" | "line" | "problem">,
): Decision | undefined {
	for (const { findings, result } of rulings) {
		const index = findings.findIndex(
			(finding) =>
				finding.review === review &&
				finding.path === path &&
				finding.line === line &&
				finding.problem === problem,
		);
		const decision = result?.decisions[index];
		if (decision) return decision;
	}
	return undefined;
}

/** Decisions that count, which is none where the project does not want them. */
export const rulingsThatCount = (
	{ adjudication }: Pick<ProjectConfig, "adjudication">,
	{ rulings = [], workers = [] }: TicketDocument,
) =>
	adjudication ? rulings.filter(({ agent }) => !workers.includes(agent)) : [];

/**
 * The disputed findings that an uninvolved agent may settle: those that would
 * send the ticket to a person now. Nothing else, so that a decision is paid for
 * only where it can change something, and only once until a person took over.
 */
export function deadlockOf(
	config: ProjectConfig,
	document: TicketDocument,
	ledger: Ledger,
): Contested[] {
	const { record, answers = [], delivered } = document;
	const { head, ticket } = record;
	if (!config.adjudication || record.state !== "in-review" || !head) return [];
	const reviews = countingReviews(document);
	const contested = contestedOn(head, answers, reviews);
	const rulings = rulingsThatCount(config, document);
	if (
		!contested.length ||
		answers.some(isSettled) ||
		contested.some((finding) => decisionOn(rulings, finding.review, finding))
	)
		return [];
	const { attempts } = ticketUsage(
		delivered ? rejectAttempt(ledger, delivered.runId) : ledger,
		ticket,
	);
	const { maxAttempts, maxDisagreementRounds: most } = config.budgets;
	if (attempts >= maxAttempts) {
		// Anything else to correct would need an attempt that nobody has.
		const blocking = reviews.flatMap(
			({ result }) => result?.findings.filter(isBlocking) ?? [],
		);
		return blocking.length === contested.length ? contested : [];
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
): { answers: Answer[]; deadlock?: { why: string } } {
	const { answers: before = [], reviews = [] } = document;
	const contested = contestedOn(head, before, countingReviews(document));
	const rulings = rulingsThatCount(config, document);
	const decisions = contested.map((finding) =>
		decisionOn(rulings, finding.review, finding),
	);
	const insisted = withInsistence(before, reviews, head);
	if (
		decisions.length &&
		decisions.every((found) => found && found.decision !== "undecided")
	)
		// From here on, earlier rounds say nothing about the next dispute.
		return {
			answers: insisted.map((answer) =>
				isUnresolved(answer) ? { ...answer, outcome: "settled" } : answer,
			),
		};
	const { length: rounds } = insisted.filter(isUnresolved);
	const { maxDisagreementRounds: most } = config.budgets;
	const isRepeated = rounds > 0 && before.some(isSettled);
	if (!isRepeated && (most === undefined || rounds < most))
		return { answers: insisted };
	return {
		answers: insisted,
		deadlock: {
			why: isRepeated
				? "The lead agent and the reviewers disagree again, although an agent with no part in the change had settled their last dispute."
				: `The lead agent and the reviewers still disagree after ${rounds} round${rounds === 1 ? "" : "s"}.${decisions.some(Boolean) ? " An agent with no part in the change could not settle it either." : ""}`,
		},
	};
}
