import type { ticketOrchestrator } from "../../claims/src/index.js";
import type { ProjectConfig } from "../../config/src/index.js";
import {
	mergeCheck,
	rulesetName,
	upToDateRule,
} from "../../contracts/src/index.js";
import {
	type BranchRule,
	mergesInto,
	mergeTarget,
	problemWith,
} from "../../policy/src/index.js";
import { type MayStart, switchFor } from "../../switches/src/index.js";
import { canStillWait, judgeChecks } from "./gate.js";
import type { ResultReader } from "./verification.js";

/** What the Git host requires before a merge into the default branch. */
export type RuleReader = {
	/** The default branch. */
	branch: string;
	/** Nothing where the Git host offers no such rules, or does not show them. */
	read(): Promise<BranchRule | undefined>;
};

/** One thing that a merge waits for, and what somebody can do about it. */
export type Reason = { what: string; why: string };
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
			return rule.canBypass
				? about(
						`GitHub does not say that the rules for \`${branch}\` also hold for the engineering App. Take that App off the list of those who may bypass them.`,
					)
				: [];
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

/** Finds the latest commit of the branch that merges go into. */
export type TargetReader = {
	target(since: string): Promise<{ latest: string; hasNewSettings: boolean }>;
};

/** Kinds of work that have to be allowed for a merge. */
export const operationsForMerge = ["review", "merge"] as const;

/** Finds what the project itself lacks for a merge, whichever is next. */
export function standingSteps(options: {
	config: ProjectConfig;
	factory: Pick<
		ReturnType<typeof ticketOrchestrator>,
		"findOwnMerge" | "waitForChecks"
	>;
	pulls: TargetReader;
	results: ResultReader;
	rule: RuleReader;
	/** The trusted commit that this process works from. */
	base: string;
	mayStart: MayStart;
}) {
	const { config, factory, pulls, results, rule, base, mayStart } = options;
	const { branch } = rule;
	const named = mergeTarget(config);
	const isAllowed = mergesInto(config, branch);

	/** Switches that are off. The one for reviews counts for real merges only. */
	async function switchReasons(): Promise<Reason[]> {
		const reasons: Reason[] = [];
		for (const operation of isAllowed
			? operationsForMerge
			: (["merge"] as const)) {
			const { refusal } = await mayStart(operation);
			if (refusal)
				reasons.push({
					what: "Switch",
					why: refusal.found
						? refusal.message
						: `GitHub did not let the factory read ${switchFor(operation).name} when it last looked, so it counts as off. The log of that run says why.`,
				});
		}
		return reasons;
	}

	/** Whether the owner named the right branch, and GitHub protects it. */
	async function ruleReasons(): Promise<Reason[]> {
		return [
			...(named !== undefined && !isAllowed
				? [
						{
							what: "Target",
							why: `the project lets the factory merge into \`${named}\`, and its default branch is \`${branch}\`. Write the right name in \`pullRequests.mergeInto\`.`,
						},
					]
				: []),
			...ruleReason(await rule.read(), branch, config),
		];
	}

	/**
	 * Why the latest commit of the target holds a merge back. The factory checks
	 * the merges for its tickets one by one, so this is about what others put
	 * there, and about a merge whose ticket was closed before its checks ended.
	 */
	async function targetReasons(
		latest: string,
		{ isNew = false } = {},
	): Promise<(change: { isRepair: boolean }) => Reason[]> {
		const checks = await results.checks(latest, { isNew });
		const { state, failed, incomplete } = judgeChecks(config, checks);
		const isFine = !checks.length || state === "passed" || state === "none";
		if (isFine) return () => [];
		const own = await factory.findOwnMerge(latest);
		if (own?.isJudged) return () => [];
		// Whoever closed the ticket of a merge vouched for what gives no result.
		if (
			own &&
			state !== "failed" &&
			!(await canStillWait(factory, own.ticket, latest, state))
		)
			return () => [];
		const because = {
			pending: `the checks of its latest commit ${latest} have not ended yet. If one never ends, cancel it, or merge the next pull request yourself.`,
			failed: `these checks failed on its latest commit ${latest}: ${failed.map(({ name }) => name).join(", ")}. Merges go on once they pass, or once a newer commit passes them.`,
			incomplete: `these checks gave no result on its latest commit ${latest}: ${incomplete.join(", ")}. Run them again, or merge the next pull request yourself.`,
		}[state];
		return ({ isRepair }) =>
			// A repair may be what it takes to get a result.
			isRepair && state !== "pending"
				? []
				: [{ what: "Default branch", why: because }];
	}

	return {
		/** Whether the owner said yes to automatic merges. */
		isAllowed,
		branch,
		ruleReasons,
		/** All that the owner decides. */
		settingReasons: async () => [
			...(await switchReasons()),
			...(await ruleReasons()),
		],
		targetReasons,
		latestTarget: () => pulls.target(base),
	};
}
export type Standing = ReturnType<typeof standingSteps>;
