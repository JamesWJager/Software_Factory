import { createHash } from "node:crypto";
import type { MergeGate } from "../../claims/src/index.js";
import type { ProjectConfig } from "../../config/src/index.js";
import type { ProjectCheck } from "../../contracts/src/index.js";
import {
	agentsSettleConflicts,
	coversMerging,
	mergesInto,
} from "../../policy/src/index.js";

/** What the project's checks mean together. */
export type ChecksVerdict = {
	state: "passed" | "failed" | "pending" | "incomplete" | "none";
	/** Whether they stand in the way of a merge. Without any, a human decides. */
	allowMerge: boolean;
	failed: ProjectCheck[];
	/** Names of those that passed. */
	passed: string[];
	/** Checks without a result that the change needs. */
	incomplete: string[];
	/** Checks the project requires that were skipped. */
	skipped: string[];
	/** Names exactly these results. */
	evidence: string;
};

/**
 * Judges a commit by the checks that ran on it. All of them count, whether the
 * project requires them or not, because a failure is a reason to look.
 */
export function judgeChecks(
	{ checks }: Pick<ProjectConfig, "checks">,
	found: ProjectCheck[],
): ChecksVerdict {
	const named = (state: ProjectCheck["state"]) =>
		found.filter((check) => check.state === state).map(({ name }) => name);
	const passed = named("passed");
	const required = checks?.required ?? [];
	const failed = found.filter(({ state }) => state === "failed");
	const incomplete = [
		// The same check can run twice, for a push and for a pull request.
		...named("stopped").filter((name) => !passed.includes(name)),
		...required.filter((name) => !found.some((check) => check.name === name)),
	];
	const state = failed.length
		? "failed"
		: named("pending").length
			? "pending"
			: incomplete.length
				? "incomplete"
				: passed.length
					? "passed"
					: "none";
	return {
		state,
		allowMerge: state === "passed" || state === "none",
		failed,
		passed: [...new Set(passed)],
		incomplete: [...new Set(incomplete)],
		skipped: required.filter(
			(name) => named("skipped").includes(name) && !passed.includes(name),
		),
		evidence: createHash("sha256")
			.update(
				JSON.stringify(found.map(({ name, state }) => [name, state]).sort()),
			)
			.digest("hex")
			.slice(0, 16),
	};
}

/** The check that a branch rule requires, for what was decided about a commit. */
export function gateCheck(
	{ state, approvedBy, isPaused }: MergeGate,
	config: Pick<ProjectConfig, "autonomyLevel" | "pullRequests">,
	defaultBranch: string,
) {
	const isAutomatic = mergesInto(config, defaultBranch);
	const { autonomyLevel, pullRequests } = config;
	/** Whether a pull request may not be merged while it is behind. */
	const mustBeUpToDate = pullRequests?.requireUpToDate ?? false;
	if (isPaused && state === "ready-to-merge")
		return {
			conclusion: "action_required" as const,
			title: "Merges are paused",
			summary:
				"This commit is ready, but earlier merged work is broken. An open issue of the factory says why, and how to resume merges.",
		};
	switch (state) {
		case "ready-to-merge":
			return {
				conclusion: "success" as const,
				title: isAutomatic ? "Ready to merge" : "A human can merge this",
				summary: `The project's checks passed, every required review is in, and nothing blocking is open.${approvedBy === undefined ? "" : ` ${approvedBy} approved this commit.`}${mustBeUpToDate ? " If it is behind the default branch, the factory brings one pull request at a time up to date, and the checks and reviews then run again." : ""} ${
					isAutomatic
						? "The factory merges it by itself when its turn comes. A comment on the pull request says when that is, and what it waits for."
						: coversMerging(config)
							? "A comment on the pull request says when its turn is. The project has not let the factory merge, so a person merges it."
							: `The project is at autonomy level ${autonomyLevel}, which leaves the merge to people.`
				}`,
			};
		case "needs-approval":
			return {
				conclusion: "action_required" as const,
				title: "A human has to approve",
				summary:
					"The reviews found nothing blocking. Somebody with write access has to approve exactly this commit in a review on GitHub. An approval from before this commit does not count, even if GitHub still shows it.",
			};
		case "needs-rework":
			return {
				conclusion: "failure" as const,
				title: "Something has to be corrected",
				summary: agentsSettleConflicts(config)
					? "A check of the project failed, a review found a problem, or it conflicts with the default branch."
					: "A check of the project failed, or a review found a problem.",
			};
		default:
			return {
				conclusion: "failure" as const,
				title: "No longer ready to merge",
				summary: "Something changed since this commit was ready.",
			};
	}
}

/** Hours after which a human has to look why there is no result. */
const longestWait = { pending: 24, incomplete: 2 };

/** Whether checks without a result still have time to get one. */
export async function canStillWait(
	factory: { waitForChecks(ticket: number, commit: string): Promise<Date> },
	ticket: number,
	commit: string,
	state: keyof typeof longestWait,
): Promise<boolean> {
	const since = await factory.waitForChecks(ticket, commit);
	return (Date.now() - since.getTime()) / 3_600_000 < longestWait[state];
}
