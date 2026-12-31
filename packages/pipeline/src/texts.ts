import type { Answer } from "../../claims/src/index.js";
import { joinWithin } from "../../contracts/src/index.js";
import {
	bySeverity,
	type Finding,
	isBlocking,
	placeOf,
} from "../../execution/src/index.js";

/** What people call an agent, for its ID. */
export type NameOf = (agent: string) => string;

export const code = (text: string) => `\`${text.replace(/[`\r\n]/g, " ")}\``;
export const counted = (count: number, what: string) =>
	`${count} ${what}${count === 1 ? "" : "s"}`;

/** GitHub takes no longer texts, and signs that are made harmless grow a bit. */
const longest = 50_000;

const describe = ({ path, line }: Pick<Finding, "path" | "line">) =>
	code(placeOf(line === undefined ? { path } : { path, line }));

/** Joins what fits. The last line, which names the commit, always does. */
const within = (entries: string[], last: string) =>
	`${joinWithin(
		entries,
		longest - last.length,
		(count) => `${count} more findings are in the factory's records.`,
	)}\n\n${last}`;

/** The author's words, and what a reviewer should know about a merge. */
export function withConflicts(change: {
	description: string;
	conflicts: string[];
}) {
	const { description, conflicts } = change;
	if (!conflicts.length) return description;
	const most = 20;
	const names = conflicts.slice(0, most).map(code).join(", ");
	const others = conflicts.length - most;
	return `${description}\n\nThe default branch and this change had both changed ${names}${others > 0 ? ` and ${counted(others, "other file")}` : ""}. Check that nothing of either side got lost there.`;
}

/** What the findings of one review come to, to go after the reviewer's name. */
export function outcomeOf(findings: Pick<Finding, "severity">[]) {
	const toFix = findings.filter(isBlocking).length;
	const optional = findings.length - toFix;
	if (!findings.length) return "found nothing to fix";
	return [
		toFix
			? `found ${counted(toFix, "problem")} to fix before merging`
			: "found nothing that has to be fixed",
		...(optional ? [counted(optional, "optional improvement")] : []),
	].join(", and ");
}

/**
 * A review as people read it on the pull request, the worst findings first.
 * GitHub shows the full name of a commit as a short link.
 */
export function renderReview(
	review: { agent: string; head: string; summary: string; findings: Finding[] },
	nameOf: NameOf,
) {
	const { agent, head, summary, findings } = review;
	return within(
		[
			`**The ${nameOf(agent)} agent ${outcomeOf(findings)}.**`,
			summary,
			...[...findings]
				.sort(bySeverity)
				.map((finding, index) =>
					[
						`**${index + 1}. ${isBlocking(finding) ? "To fix" : "Optional"} (${finding.severity})** in ${describe(finding)}`,
						finding.problem,
						`**What shows it:** ${finding.evidence}`,
						`**What should happen:** ${finding.expected}`,
					].join("\n\n"),
				),
		],
		`Reviewed at commit ${head}.`,
	);
}

/** What the lead agent answers, as people read it on the pull request. */
export function renderAnswer(
	answer: Pick<Answer, "correction" | "disputes"> & {
		agent: string;
		head: string;
	},
	nameOf: NameOf,
) {
	const { agent, head, correction, disputes } = answer;
	const { length } = disputes;
	const author = `The ${nameOf(agent)} agent`;
	return within(
		[
			...(correction
				? [
						`**${author} corrected this change:** ${correction.title}`,
						correction.description,
					]
				: []),
			...(length
				? [
						`**${author} disagrees with ${counted(length, "finding")}.** The reviewers look at ${length === 1 ? "it" : "them"} again.`,
					]
				: []),
			...disputes.map(({ agent: reviewer, problem, reason, ...place }, index) =>
				[
					`**${index + 1}.** ${describe(place)}, found by the ${nameOf(reviewer)} agent`,
					problem.replace(/^/gm, "> "),
					`**Why it disagrees:** ${reason}`,
				].join("\n\n"),
			),
		],
		`This is about commit ${head}.`,
	);
}
