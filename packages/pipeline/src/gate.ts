import { createHash } from "node:crypto";
import type { MergeGate } from "../../claims/src/index.js";
import type { ProjectConfig } from "../../config/src/index.js";
import type { ProjectCheck } from "../../contracts/src/index.js";

/** What the project's checks mean together. */
export type ChecksVerdict = {
	state: "passed" | "failed" | "pending" | "missing" | "none";
	failed: ProjectCheck[];
	/** Checks the project requires that did not run. */
	missing: string[];
	/** Names exactly these results. */
	evidence: string;
};

/**
 * Judges a commit by the checks that ran on it. All of them count, whether the
 * project requires them or not, because a failure is a reason to look.
 */
export function judgeChecks(
	{ checks }: ProjectConfig,
	found: ProjectCheck[],
): ChecksVerdict {
	const failed = found.filter(({ state }) => state === "failed");
	const missing = (checks?.required ?? []).filter(
		(name) => !found.some((check) => check.name === name),
	);
	const isPending = found.some(({ state }) => state === "pending");
	return {
		// A check that starts others does so before it ends, so none is missing yet.
		state: failed.length
			? "failed"
			: isPending
				? "pending"
				: missing.length
					? "missing"
					: found.length
						? "passed"
						: "none",
		failed,
		missing,
		evidence: createHash("sha256")
			.update(
				JSON.stringify(found.map(({ name, state }) => [name, state]).sort()),
			)
			.digest("hex")
			.slice(0, 16),
	};
}

/** The check that a branch rule requires, for what was decided about a commit. */
export function gateCheck({ state, approvedBy }: MergeGate) {
	switch (state) {
		case "ready-to-merge":
			return {
				conclusion: "success" as const,
				title: "A human can merge this",
				summary: `The project's checks passed, every required review is in, and nothing blocking is open.${approvedBy === undefined ? "" : ` ${approvedBy} approved this commit.`}`,
			};
		case "needs-approval":
			return {
				conclusion: "action_required" as const,
				title: "A human has to approve",
				summary:
					"The reviews found nothing blocking. Somebody with write access has to approve exactly this commit in a review on GitHub.",
			};
		case "needs-rework":
			return {
				conclusion: "failure" as const,
				title: "Something has to be corrected",
				summary: "A check of the project failed, or a review found a problem.",
			};
		default:
			return {
				conclusion: "failure" as const,
				title: "No longer ready to merge",
				summary: "Something changed since this commit was ready.",
			};
	}
}
