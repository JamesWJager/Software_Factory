import type { ticketOrchestrator } from "../../claims/src/index.js";
import type { ProjectConfig } from "../../config/src/index.js";
import { agentsSettleConflicts } from "../../policy/src/index.js";
import { messageOf } from "./handoff.js";
import type { PullRequestMerger } from "./merging.js";
import type { BranchUpdater } from "./updating.js";

/**
 * Says on a finished pull request that it conflicts with the default branch,
 * where no agent settles that. It blocks the merge, and only a person goes on.
 */
export function conflictSteps(options: {
	config: ProjectConfig;
	factory: Pick<ReturnType<typeof ticketOrchestrator>, "changesInLine">;
	pulls: Pick<PullRequestMerger, "conflictsWith"> &
		Pick<BranchUpdater, "commentOnce">;
	/** The default branch. */
	branch: string;
}) {
	const { config, factory, pulls, branch } = options;

	/** Comments once for each commit. Answers only with what went wrong. */
	async function tellConflicts(): Promise<string | undefined> {
		if (agentsSettleConflicts(config)) return undefined;
		// People merge also while the factory has paused its own merges.
		const { line } = await factory.changesInLine({ includingPaused: true });
		const problems: string[] = [];
		for (const { ticket, state, head, pullRequest } of line) {
			if (state !== "ready-to-merge" && state !== "needs-approval") continue;
			try {
				// Nothing while GitHub has not worked it out. A later start asks again.
				if (!(await pulls.conflictsWith({ pullRequest, head }))) continue;
				await pulls.commentOnce(
					pullRequest,
					`conflict-${head}`,
					`**This pull request conflicts with the default branch.** \`${branch}\` and commit ${head} of this pull request changed the same lines, so GitHub cannot merge them. The factory leaves this to you, because people merge in this project.\n\nTo go on, merge \`${branch}\` into the branch of this pull request and resolve the conflicts, with **Resolve conflicts** on this page if GitHub offers it, or else with Git. The checks and reviews then run again on the new commit, and an approval that was needed has to be given again.`,
				);
			} catch (error) {
				problems.push(
					`Nobody could say on the pull request of #${ticket} whether it conflicts: ${messageOf(error)}`,
				);
			}
		}
		return problems.join("\n") || undefined;
	}

	return { tellConflicts };
}
