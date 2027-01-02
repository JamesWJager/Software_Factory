import { createHash } from "node:crypto";
import {
	byPlace,
	type ticketOrchestrator,
	type Waiting,
} from "../../claims/src/index.js";
import type { ProjectConfig } from "../../config/src/index.js";
import { mergeCheck } from "../../contracts/src/index.js";
import {
	type BranchRule,
	coversMerging,
	problemWith,
} from "../../policy/src/index.js";
import { type MayStart, unlessHeldBack } from "../../switches/src/index.js";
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

const first = ({ changes }: Order) => changes.filter(isInLine).sort(byPlace);
type Order = NonNullable<
	Awaited<ReturnType<ReturnType<typeof ticketOrchestrator>["mergeLine"]>>
>;
type InLine = Waiting & { since: string };
const isInLine = (change: Waiting): change is InLine =>
	change.state === "ready-to-merge" &&
	change.since !== undefined &&
	!change.isMerged &&
	!change.isOver;
const named = ({ pullRequest }: Waiting) => `pull request ${pullRequest}`;

/** What only this change waits for. Empty once it is ready to merge. */
function ownReasons({
	state,
	head,
	ticket,
	waitsForChecks,
}: Waiting): Reason[] {
	switch (state) {
		case "ready-to-merge":
			return [];
		case "needs-approval":
			return [
				{
					what: "Approval",
					why: `somebody with write access has to approve commit ${head} in a review on GitHub.`,
				},
			];
		case "in-review":
			return [
				waitsForChecks
					? {
							what: "Checks",
							why: "the project's own checks have not all given a result for the latest commit.",
						}
					: {
							what: "Review",
							why: "something changed since it was finished, so the factory looks at it again.",
						},
			];
		case "needs-rework":
		case "in-progress":
			return [
				{
					what: "Correction",
					why: "a check failed, a review found a problem, or it conflicts with the default branch. An agent corrects that first.",
				},
			];
		default:
			return [
				{
					what: "A person",
					why: `the factory does not go on with ticket ${ticket} by itself. The ticket says why.`,
				},
			];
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
			`GitHub shows the factory no rules for \`${branch}\`. A private repository needs a paid plan for them.`,
		);
	switch (problemWith(rule, config)) {
		case undefined:
			return [];
		case "unprotected":
			return about(
				`no active rule for \`${branch}\` requires the check \`${mergeCheck}\` from the review App. Turn on the ruleset "Software Factory" in the settings of the repository, or run setup again if it is missing.`,
			);
		case "too-loose":
			return about(
				`the project wants pull requests to be up to date, and the rule for \`${branch}\` does not ask for that. Turn on "Require branches to be up to date before merging" there.`,
			);
		case "too-strict":
			return about(
				`the rule for \`${branch}\` asks for pull requests that are up to date, and the project does not. Turn that off in the rule, or set \`pullRequests.requireUpToDate\` to \`true\`.`,
			);
	}
}

const nothingYet =
	"*The factory only shows this order for now. It merges nothing, so a person still merges.*";

/**
 * Shows in which order the factory would merge its finished pull requests, and
 * what each waits for. It merges nothing and asks nobody to.
 */
export function orderSteps(options: {
	config: ProjectConfig;
	factory: ReturnType<typeof ticketOrchestrator>;
	pulls: {
		commentInPlace(
			pullRequest: number,
			key: string,
			text: string,
		): Promise<void>;
	};
	rule: RuleReader;
	mayStart: MayStart;
}) {
	const { config, factory, pulls, rule, mayStart } = options;

	/** What holds every merge at the moment, whichever change is next. */
	async function commonReasons({ changes }: Order): Promise<Reason[]> {
		const { refusal } = await mayStart("merge");
		// An outage passes. What people read stays as it was until then.
		if (refusal && !refusal.found) throw refusal;
		const checked = changes.filter(
			({ state, isOver }) => state === "verifying" && !isOver,
		);
		return [
			...(refusal ? [{ what: "Switch", why: refusal.message }] : []),
			...ruleReason(await rule.read(), rule.branch, config),
			...checked.map((change) => ({
				what: "Another merge",
				why: `${named(change)} was merged, and the checks of the result on \`${rule.branch}\` have not ended yet.`,
			})),
		];
	}

	function textFor(change: Waiting, order: Order, common: Reason[]) {
		if (change.isMerged)
			return "**This pull request was merged, so it is no longer in line.** Its ticket says what the checks found afterwards.";
		if (change.isOver)
			return "**This pull request is not in line to merge.** Its ticket is closed, so the factory does nothing more with it.";
		const isPaused = order.isPaused && !change.isRepair;
		// While merges are paused, only a repair can be next.
		const line = first(order).filter(
			({ isRepair }) => isRepair || !order.isPaused,
		);
		const place = line.findIndex(({ ticket }) => ticket === change.ticket);
		const reasons = [
			...ownReasons(change),
			...(isPaused
				? [
						{
							what: "Pause",
							why: "merges are paused, because earlier merged work is broken. An open issue of the factory says why, and how to go on.",
						},
					]
				: []),
			...common,
		];
		const title =
			place > 0
				? `This pull request is number ${place + 1} in line to merge.`
				: place < 0
					? isPaused && isInLine(change)
						? "This pull request keeps its place in line, but merges are paused."
						: "This pull request is not in line to merge yet."
					: reasons.length
						? "This pull request is next in line to merge, but something holds it back."
						: "This pull request is next in line to merge.";
		const most = 10;
		const others = line.length - most;
		return [
			`**${title}**`,
			...(line.length > 1
				? [
						`The order now: ${line.slice(0, most).map(named).join(", then ")}${others > 0 ? `, and ${others} more` : ""}. Whichever was ready first goes first, one at a time.`,
					]
				: []),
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

	/** Says it on one pull request. Answers false when it has to look again. */
	async function show(change: Waiting, text: string) {
		const shown = createHash("sha256").update(text).digest("hex").slice(0, 16);
		if (change.shown === shown && !change.isOver) return true;
		// Somebody else's words can be there already, or have arrived last.
		await pulls.commentInPlace(change.pullRequest, "merge-order", text);
		return factory.noteShown(change, shown);
	}

	/**
	 * Brings what people read in line with the order as it is now. Nothing of the
	 * kind is there in a project whose autonomy level leaves merges to people.
	 */
	async function showOrder(): Promise<string | undefined> {
		const isCovered = coversMerging(config);
		for (let attempt = 1; ; attempt++) {
			const order = await factory.mergeLine();
			if (!order) return undefined;
			const notes = order.problems.map(
				({ ticket, message }) =>
					`The turn of #${ticket} is not known: ${message}`,
			);
			const { changes } = order;
			const isWaiting = changes.some(
				({ isMerged, isOver }) => !isMerged && !isOver,
			);
			const common = isCovered && isWaiting ? await commonReasons(order) : [];
			let isSettled = true;
			for (const change of changes)
				try {
					isSettled =
						(await (isCovered
							? show(change, textFor(change, order, common))
							: show({ ...change, isOver: true }, leftToPeople(change)))) &&
						isSettled;
				} catch (error) {
					unlessHeldBack(error);
					notes.push(
						`The turn of #${change.ticket} is not shown: ${messageOf(error)}`,
					);
				}
			// Another job knew something newer, or older. This one looks again.
			if (!isSettled && attempt < 3) continue;
			const line = isCovered ? first(order) : [];
			if (line.length)
				notes.push(
					`Order of merges: ${line.map(({ ticket }) => `#${ticket}`).join(", ")}. The factory only shows it and merges nothing`,
				);
			return notes.join("\n") || undefined;
		}
	}

	/** The project went back to a lower level, so nobody has a turn any more. */
	const leftToPeople = ({ isMerged }: Waiting) =>
		isMerged
			? "**This pull request was merged, so it is no longer in line.**"
			: `**The factory shows no order of merges here any more.** The project is at autonomy level ${config.autonomyLevel}, which leaves merges to people.`;

	return { showOrder };
}
