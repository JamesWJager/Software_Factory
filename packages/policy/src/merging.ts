import type { ProjectConfig } from "../../config/src/index.js";
import { mergeCheck } from "../../contracts/src/index.js";

/** From this autonomy level on, the owner lets the factory merge. */
export const mergingLevel = 4;

/**
 * Whether the project's autonomy level covers merges. That alone merges nothing:
 * the switch, the branch rule and everything a change needs count as well.
 */
export const coversMerging = ({
	autonomyLevel,
}: Pick<ProjectConfig, "autonomyLevel">) => autonomyLevel >= mergingLevel;

/** What the Git host requires of a pull request into the default branch. */
export type BranchRule = {
	/** The checks that have to pass, and the App each has to come from. */
	requiredChecks: { name: string; appId: number | undefined }[];
	/** Whether a branch must contain the latest commit first. */
	requiresUpToDate: boolean;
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
