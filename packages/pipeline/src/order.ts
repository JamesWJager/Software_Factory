import { createHash } from "node:crypto";
import {
	type Eligible,
	inOrder,
	isEligible,
	type Order,
	type PullRequests,
	type Turn,
	type ticketOrchestrator,
	waitsFor,
} from "../../claims/src/index.js";
import type { ProjectConfig } from "../../config/src/index.js";
import { coversMerging } from "../../policy/src/index.js";
import { unlessHeldBack } from "../../switches/src/index.js";
import { messageOf } from "./handoff.js";
import type { Reason, Standing } from "./standing.js";
import type { BranchComparer } from "./updating.js";

const named = ({ pullRequest }: { pullRequest: number | undefined }) =>
	`pull request ${pullRequest}`;

/** What only this change waits for. Nothing once it is ready to merge. */
function ownReason(
	{ state, head, ticket, waitsForChecks, hasConflict }: Turn,
	/** Whether the factory goes on with the others while an agent works. */
	isAllowed: boolean,
): Reason | undefined {
	switch (state) {
		case "ready-to-merge":
			return undefined;
		case "needs-approval":
			return {
				what: "Approval",
				why: `somebody with write access has to approve commit ${head} in a review on GitHub.`,
			};
		case "in-review":
			return waitsForChecks
				? {
						what: "Checks",
						why: "the project's own checks have not all given a result for the latest commit.",
					}
				: {
						what: "Review",
						why: "something changed since it was finished, so the factory has to look at it again.",
					};
		case "needs-rework":
		case "ready-for-agent":
		case "in-progress":
			return hasConflict
				? {
						what: "Conflict",
						why: `it and the default branch changed the same lines. The agent that wrote it settles that, and then the checks and reviews run again.${isAllowed ? " The others go ahead meanwhile." : ""}`,
					}
				: {
						what: "Correction",
						why: "a check failed or a review found a problem. An agent corrects that first.",
					};
		case "needs-triage":
			return {
				what: "Ticket",
				why: `the factory has to read ticket ${ticket} again first.`,
			};
		case "needs-info":
			return {
				what: "Answer",
				why: `the factory asked something on ticket ${ticket} and needs an answer.`,
			};
		case "blocked":
			return {
				what: "Another ticket",
				why: `ticket ${ticket} has to wait until another one is done.`,
			};
		default:
			return {
				what: "A person",
				why: `the factory does not go on with ticket ${ticket} by itself. The ticket says why.`,
			};
	}
}

/** Pull requests that one comment names. */
const mostListed = 10;
const nothingYet =
	"*The factory only shows this order. It merges nothing until the project lets it, with `pullRequests.mergeInto`, so a person still merges.*";
const byItself =
	"*The factory merges it by itself when its turn comes and nothing holds it back.*";
const pause: Reason = {
	what: "Pause",
	why: "merges are paused, because earlier merged work is broken. An open issue of the factory says why, and how to go on.",
};

/** Shows in which order pull requests are merged, and what each waits for. */
export function orderSteps(options: {
	config: ProjectConfig;
	factory: ReturnType<typeof ticketOrchestrator>;
	pulls: Pick<PullRequests, "commentInPlace"> & BranchComparer;
	standing: Standing;
}) {
	const { config, factory, pulls, standing } = options;
	const { branch, isAllowed } = standing;
	const { requireUpToDate = false } = config.pullRequests ?? {};

	/** What the project itself lacks for any merge at the moment. */
	async function projectReasons() {
		const settings = await standing.settingReasons();
		if (!isAllowed) return () => settings;
		const { latest } = await standing.latestTarget();
		const ofTarget = await standing.targetReasons(latest);
		return (turn: Turn): Reason[] => [
			...refusal(turn),
			...settings,
			...ofTarget(turn),
		];
	}

	/** What earlier merges still hold back. */
	const mergeReasons = (order: Order, turn: Turn): Reason[] => [
		...(order.merging && order.merging.ticket !== turn.ticket
			? [
					{
						what: "Another merge",
						why: order.merging.isStuck
							? `nobody knows whether ${named(order.merging)} was merged. Somebody has to look at it, as ticket ${order.merging.ticket} says.`
							: `the factory is merging ${named(order.merging)}, and does not know the result yet.`,
					},
				]
			: []),
		...waitsFor(order, turn).map((merge) => ({
			what: "Another merge",
			why: merge.isRunning
				? `${named(merge)} was merged, and the checks of the result on \`${branch}\` have not ended yet.`
				: `${named(merge)} was merged, and nothing shows whether the result works. Somebody has to look at it and close ticket ${merge.ticket}.`,
		})),
		// Nobody knows whether these were merged, so nothing else may be.
		...order.problems.map(({ ticket }) => ({
			what: "Records",
			why: `the factory cannot read what it wrote down about ticket ${ticket}. The log of its last run says why.`,
		})),
	];
	const outdated: Reason = {
		what: "Up to date",
		why: `it lacks the latest commits of \`${branch}\`. The factory brings one pull request at a time up to date, at most as often for each ticket as \`pullRequests.maxUpdates\` says. The checks, the reviews and any approval then start again. One that is up to date already can go ahead.`,
	};
	/**
	 * Tickets of changes that lack the latest commit of the branch. Where that
	 * holds nothing back, only the next one matters.
	 */
	async function findBehind(order: Order, notes: string[]) {
		const line = inOrder(order).slice(0, requireUpToDate ? mostListed : 1);
		const found = await Promise.all(
			line.map(({ head, ticket }) =>
				pulls.missing(head).catch((error) => {
					notes.push(
						`Nobody knows whether #${ticket} is behind: ${messageOf(error)}`,
					);
					return undefined;
				}),
			),
		);
		return line.flatMap(({ ticket }, index) =>
			found[index] === undefined ? [] : [ticket],
		);
	}
	/** What came of the last attempt, which somebody may have to do something about. */
	const refusal = ({ refused, head }: Turn): Reason[] =>
		refused && refused.head === head
			? [
					{
						what: "Merge",
						why: `the factory could not merge this commit: ${refused.why.replace(/\s+/g, " ")}. The others go ahead meanwhile. The factory tries again when something happens on this pull request or its ticket, when \`${branch}\` gets a new commit, or after about an hour once no other is left. You can also merge it yourself, if GitHub lets you.`,
					},
				]
			: [];

	function textFor(
		turn: Turn,
		order: Order,
		project: (turn: Turn) => Reason[],
		behind: number[],
	) {
		if (turn.isMerged)
			return `**This pull request was merged, so it has no turn any more.** ${turn.mergedBehind ? `At that moment it lacked the latest commits of \`${branch}\`, which the project allows. So nobody had checked the two together before. ` : ""}Its ticket says what the checks found afterwards.`;
		if (turn.isOver)
			return "**This pull request has no turn.** Its ticket is closed, so the factory does nothing more with it.";
		if (!coversMerging(config))
			return `**The factory shows no order of merges here any more.** The project is at autonomy level ${config.autonomyLevel}, which leaves merges to people.`;
		if (order.merging?.ticket === turn.ticket)
			return order.merging.isStuck
				? `**Nobody knows whether this pull request was merged.** The factory asked GitHub to merge it and cannot tell what happened. Look here and at \`${branch}\`. Close ticket ${turn.ticket} if its work is there. If it is not, add \`ready-for-agent\` to the ticket yourself. Nothing else is merged meanwhile.`
				: "**The factory is merging this pull request.** If GitHub's answer gets lost, the factory looks there what happened before it does anything else.";
		const isPaused = order.isPaused && !turn.isRepair;
		const line = inOrder(order);
		const place = line.findIndex(({ ticket }) => ticket === turn.ticket);
		const isBehind = behind.includes(turn.ticket);
		const reasons = [
			ownReason(turn, isAllowed) ?? [],
			isBehind && requireUpToDate ? outdated : [],
			isPaused ? pause : [],
			mergeReasons(order, turn),
			project(turn),
		].flat();
		return [
			`**${titleFor(place, turn, reasons.length > 0)}**`,
			...(line.length > 1 ? [listOf(line)] : []),
			...(reasons.length
				? [
						`${place > 0 ? "It also" : "It"} waits for this:\n\n${reasons.map(({ what, why }) => `- **${what}:** ${why}`).join("\n")}`,
					]
				: place === 0
					? [
							`Nothing holds it back that the factory looks at.${isAllowed ? "" : ` GitHub shows further down on this page whether it conflicts with \`${branch}\`.`}`,
						]
					: []),
			...(isBehind && !requireUpToDate
				? [
						`It lacks the latest commits of \`${branch}\`. The project allows a merge like that, so a problem between the two can show only afterwards. The factory checks the result on \`${branch}\`.`,
					]
				: []),
			isAllowed ? byItself : nothingYet,
		].join("\n\n");
	}
	function titleFor(place: number, turn: Turn, isHeld: boolean) {
		if (place > 0)
			return `This pull request is number ${place + 1} in line to merge.`;
		if (place === 0)
			return `This pull request is next in line to merge${isHeld ? ", but something holds it back" : ""}.`;
		return isEligible(turn)
			? "This pull request keeps its place in line, but merges are paused."
			: "This pull request is not in line to merge yet.";
	}
	function listOf(line: Eligible[]) {
		const others = line.length - mostListed;
		return `The order now: ${line.slice(0, mostListed).map(named).join(", then ")}${others > 0 ? `, and ${others} more` : ""}. Whichever was ready first goes first, one at a time.${line[0]?.isRepair ? " A repair of the default branch goes before the others." : ""}`;
	}

	/** Says it on one pull request. Answers false when it has to look again. */
	async function show(turn: Turn, text: string, isCertain: boolean) {
		const shown = createHash("sha256").update(text).digest("hex").slice(0, 16);
		if (turn.shown === shown && !turn.isOver && isCertain) return true;
		await pulls.commentInPlace(turn.pullRequest, "merge-order", text);
		// Two jobs can write at once. Then the later save makes its job look again.
		return factory.noteShown(turn, shown);
	}

	/**
	 * Brings what people read in line with the order as it is now. With `again`
	 * it also compares the comments themselves, in case a job stopped between
	 * writing one and noting that.
	 */
	async function showOrder({
		again = false,
	} = {}): Promise<string | undefined> {
		const isCovered = coversMerging(config);
		for (let attempt = 1; ; attempt++) {
			const order = await factory.mergeOrder();
			if (!order) return undefined;
			const notes = order.problems.map(
				({ ticket, message }) =>
					`The turn of #${ticket} is not known: ${message}`,
			);
			const isAnyWaiting = order.turns.some(
				({ isMerged, isOver }) => !isMerged && !isOver,
			);
			const project =
				isCovered && isAnyWaiting ? await projectReasons() : () => [];
			const behind = isCovered ? await findBehind(order, notes) : [];
			let isSettled = true;
			for (const turn of order.turns)
				try {
					const text = textFor(turn, order, project, behind);
					const isDone = await show(turn, text, attempt === 1 && !again);
					isSettled &&= isDone;
				} catch (error) {
					unlessHeldBack(error);
					notes.push(
						`The turn of #${turn.ticket} is not shown: ${messageOf(error)}`,
					);
				}
			// Another job wrote something at the same time, newer or older.
			if (!isSettled && attempt < 3) continue;
			const line = isCovered ? inOrder(order) : [];
			if (line.length)
				notes.push(
					`Order of merges: ${line.map(({ ticket }) => `#${ticket}`).join(", ")}${isAllowed ? "" : ". The factory only shows it and merges nothing"}`,
				);
			return notes.join("\n") || undefined;
		}
	}

	return { showOrder };
}
