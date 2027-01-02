import type { ProjectConfig } from "../../config/src/index.js";
import { mergeCheck } from "../../contracts/src/index.js";

/** From this autonomy level on, the owner can let the factory merge. */
export const mergingLevel = 4;

/**
 * Whether the project's autonomy level covers merges. That alone merges nothing:
 * the switch, the branch rule and everything a change needs count as well.
 */
export const coversMerging = ({
	autonomyLevel,
}: Pick<ProjectConfig, "autonomyLevel">) => autonomyLevel >= mergingLevel;

/**
 * The branch into which the owner lets the factory merge. Only the default
 * branch of the repository counts, which `mergesInto` compares. The level alone is no
 * such yes, because there was a version in which it merged nothing.
 */
export const mergeTarget = ({
	autonomyLevel,
	pullRequests,
}: Pick<ProjectConfig, "autonomyLevel" | "pullRequests">) =>
	coversMerging({ autonomyLevel }) ? pullRequests?.mergeInto : undefined;

/** Whether the owner lets the factory merge into the default branch. */
export const mergesInto = (
	config: Pick<ProjectConfig, "autonomyLevel" | "pullRequests">,
	defaultBranch: string,
) => mergeTarget(config) === defaultBranch;

/**
 * Whether agents settle conflicts with the default branch. Where people merge
 * and the project wants nothing more, people do.
 */
export const agentsSettleConflicts = (
	config: Pick<ProjectConfig, "autonomyLevel" | "pullRequests">,
) =>
	config.pullRequests?.requireUpToDate === true ||
	mergeTarget(config) !== undefined;

/** What the Git host requires of a pull request into the default branch. */
export type BranchRule = {
	/** The checks that have to pass, and the App each has to come from. */
	requiredChecks: { name: string; appId: number | undefined }[];
	/** Whether a branch must contain the latest commit first. */
	requiresUpToDate: boolean;
	/**
	 * Whether the Git host lets whoever asked get around one of the rules, also
	 * when it does not say. Nothing when nobody looked.
	 */
	canBypass?: boolean;
};

/**
 * Why a branch rule does not enforce what the project decided, if it does not.
 * `unprotected` means that a pull request could be merged without the check of
 * the review App. The others mean that only one of rule and setting asks for
 * pull requests that are up to date.
 */
export function problemWith(
	{ requiredChecks, requiresUpToDate }: BranchRule,
	{
		identities,
		pullRequests,
	}: Pick<ProjectConfig, "identities" | "pullRequests">,
): "unprotected" | "too-loose" | "too-strict" | undefined {
	const appId = identities.review?.appId;
	if (
		appId === undefined ||
		!requiredChecks.some(
			(check) => check.name === mergeCheck && check.appId === appId,
		)
	)
		return "unprotected";
	const requireUpToDate = pullRequests?.requireUpToDate ?? false;
	if (requiresUpToDate === requireUpToDate) return undefined;
	return requireUpToDate ? "too-loose" : "too-strict";
}
