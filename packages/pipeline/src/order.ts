import { createHash } from "node:crypto";
import {
	byPlace,
	type PullRequests,
	type Turn,
	type ticketOrchestrator,
} from "../../claims/src/index.js";
import type { ProjectConfig } from "../../config/src/index.js";
import {
	mergeCheck,
	rulesetName,
	upToDateRule,
} from "../../contracts/src/index.js";
import {
	type BranchRule,
	coversMerging,
	problemWith,
} from "../../policy/src/index.js";
import {
	type MayStart,
	switchFor,
	unlessHeldBack,
} from "../../switches/src/index.js";
import { messageOf } from "./handoff.js";

/** What the Git host requires before a merge into the default branch. */
export type RuleReader = {
	/** The default branch. */
	branch: string;
	/** Nothing where the Git host offers no such rules, or does not show them. */
	read(): Promise<BranchRule | undefined>;
};

/** One thing that a merge waits for, and what somebody can do about it. */
type Reason = { what: string; why: string };
type Order = NonNullable<
	Awaited<ReturnType<ReturnType<typeof ticketOrchestrator>["mergeOrder"]>>
>;
type Eligible = Turn & { since: string };
const isEligible = (turn: Turn): turn is Eligible =>
	turn.state === "ready-to-merge" &&
	turn.since !== undefined &&
	!turn.isMerged &&
	!turn.isOver;
/** All that could be merged, the next one first. */
const inOrder = ({ turns }: Order) => turns.filter(isEligible).sort(byPlace);
const named = ({ pullRequest }: { pullRequest: number | undefined }) =>
	`pull request ${pullRequest}`;

/** What only this change waits for. Nothing once it is ready to merge. */
function ownReason({
	state,
	head,
	ticket,
	waitsForChecks,
}: Turn): Reason | undefined {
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
			return {
				what: "Correction",
				why: "a check failed, a review found a problem, or it conflicts with the default branch. An agent corrects that first.",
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

/** Says what is wrong with the branch rule, and where to put it right. */
function ruleReason(
	rule: BranchRule | undefined,
	branch: string,
	config: ProjectConfig,
): Reason[] {
	const about = (why: string) => [{ what: "Branch rule", why }];
	if (!rule)
		return about(
			`GitHub shows the factory no rules for \`${branch}\`. A private repository may need a paid plan for them.`,
		);
	switch (problemWith(rule, config)) {
		case undefined:
			return [];
		case "unprotected":
			return about(
				`no active rule for \`${branch}\` requires the check \`${mergeCheck}\` from the review App. Turn on the ruleset "${rulesetName}" in the settings of the repository, or run setup again if it is missing.`,
			);
		case "too-loose":
			return about(
				`the project wants pull requests to be up to date, and the rule for \`${branch}\` does not ask for that. Turn on "${upToDateRule}" there.`,
			);
		case "too-strict":
			return about(
				`the rule for \`${branch}\` asks for pull requests that are up to date, and the project does not. Turn that off in the rule, or set \`pullRequests.requireUpToDate\` to \`true\`.`,
			);
	}
}

const nothingYet =
	"*The factory only shows this order for now. It merges nothing, so a person still merges.*";
const pause: Reason = {
	what: "Pause",
	why: "merges are paused, because earlier merged work is broken. An open issue of the factory says why, and how to go on.",
};

/**
 * Shows in which order the factory would merge its finished pull requests, and
 * what each waits for. It merges nothing and asks nobody to.
 */
export function orderSteps(options: {
	config: ProjectConfig;
	factory: ReturnType<typeof ticketOrchestrator>;
	pulls: Pick<PullRequests, "commentInPlace">;
	rule: RuleReader;
	mayStart: MayStart;
}) {
	const { config, factory, pulls, rule, mayStart } = options;

	/** What the project itself lacks for any merge at the moment. */
	async function projectReasons(): Promise<Reason[]> {
		const { refusal } = await mayStart("merge");
		const { name } = switchFor("merge");
		return [
			...(refusal
				? [
						{
							what: "Switch",
							why: refusal.found
								? refusal.message
								: `GitHub did not let the factory read ${name} when it last looked, so it counts as off. The log of that run says why.`,
						},
					]
				: []),
			...ruleReason(await rule.read(), rule.branch, config),
		];
	}

	/** What earlier merges still hold back. */
	const mergeReasons = (
		{ unverified, problems }: Order,
		{ isRepair }: Turn,
	): Reason[] => [
		...unverified
			// A repair may be what it takes to get a result.
			.filter(({ isRunning }) => isRunning || !isRepair)
			.map((merge) => ({
				what: "Another merge",
				why: merge.isRunning
					? `${named(merge)} was merged, and the checks of the result on \`${rule.branch}\` have not ended yet.`
					: `${named(merge)} was merged, and nothing shows whether the result works. Somebody has to look at it and close ticket ${merge.ticket}.`,
			})),
		// Nobody knows whether these were merged, so nothing else may be.
		...problems.map(({ ticket }) => ({
			what: "Records",
			why: `the factory cannot read what it wrote down about ticket ${ticket}. The log of its last run says why.`,
		})),
	];

	function textFor(turn: Turn, order: Order, project: Reason[]) {
		if (turn.isMerged)
			return "**This pull request was merged, so it has no turn any more.** Its ticket says what the checks found afterwards.";
		if (turn.isOver)
			return "**This pull request has no turn.** Its ticket is closed, so the factory does nothing more with it.";
		if (!coversMerging(config))
			return `**The factory shows no order of merges here any more.** The project is at autonomy level ${config.autonomyLevel}, which leaves merges to people.`;
		const isPaused = order.isPaused && !turn.isRepair;
		// While merges are paused, only a repair can be next.
		const line = inOrder(order).filter(
			({ isRepair }) => isRepair || !order.isPaused,
		);
		const place = line.findIndex(({ ticket }) => ticket === turn.ticket);
		const reasons = [
			ownReason(turn) ?? [],
			isPaused ? pause : [],
			mergeReasons(order, turn),
			project,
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
							"Nothing holds it back that the factory looks at so far. It does not look yet at whether the pull request is behind the default branch or conflicts with it.",
						]
					: []),
			nothingYet,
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
		const most = 10;
		const others = line.length - most;
		return `The order now: ${line.slice(0, most).map(named).join(", then ")}${others > 0 ? `, and ${others} more` : ""}. Whichever was ready first goes first, one at a time.`;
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
			const project = isCovered && isAnyWaiting ? await projectReasons() : [];
			let isSettled = true;
			for (const turn of order.turns)
				try {
					const text = textFor(turn, order, project);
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
					`Order of merges: ${line.map(({ ticket }) => `#${ticket}`).join(", ")}. The factory only shows it and merges nothing`,
				);
			return notes.join("\n") || undefined;
		}
	}

	return { showOrder };
}
