import type { ProjectConfig } from "../../config/src/index.js";
import {
	entryPointOf,
	pinnedRevision,
	readAdjustments,
	renderEntryPoint,
	timeoutsOf,
	withCommentsOf,
	workflowPath,
	writtenSecrets,
} from "../../distribution/src/index.js";
import { readProjectFile } from "./files.js";
import { type RecordedFile, recordOf } from "./manifest.js";

/** What setup would write, keeping the project's time limits and comments if it can. */
export function proposeWorkflow(
	factoryRoot: string,
	config: ProjectConfig,
	revision: string,
	current: string | undefined,
	recorded: RecordedFile | undefined,
): { content: string; isOurs: boolean } {
	const entryPoint = entryPointOf(factoryRoot, config, revision);
	const pinned = pinnedRevision(current ?? "");
	const read =
		current !== undefined && pinned !== undefined
			? readAdjustments(current, {
					...entryPoint,
					revision: pinned,
					// The project may have named other secrets since.
					secrets: writtenSecrets(current),
				})
			: undefined;
	if (!read || "problem" in read) {
		// An earlier factory may have written other triggers or jobs.
		const isOurs =
			current !== undefined &&
			recorded?.unadjusted !== undefined &&
			recordOf(workflowPath, current).unadjusted === recorded.unadjusted;
		if (!isOurs) return { content: renderEntryPoint(entryPoint), isOurs };
		const timeouts = timeoutsOf(current);
		const content = renderEntryPoint(entryPoint, { timeouts });
		return { content: withCommentsOf(current, content), isOurs };
	}
	return {
		// The formatting stays until there is something to change, comments always.
		content:
			current !== undefined &&
			!("problem" in readAdjustments(current, entryPoint))
				? current
				: withCommentsOf(
						current ?? "",
						renderEntryPoint(entryPoint, read.adjustments),
					),
		isOurs: true,
	};
}

/**
 * Whether this is what setup writes for a configuration, at the commit that the
 * workflow names, apart from what the project may adjust.
 */
export function isWrittenBySetup(
	factoryRoot: string,
	config: ProjectConfig,
	workflow: string,
): boolean {
	const revision = pinnedRevision(workflow);
	if (revision === undefined) return false;
	const entryPoint = entryPointOf(factoryRoot, config, revision);
	return !("problem" in readAdjustments(workflow, entryPoint));
}

/** Says why a project's workflow must not run this revision, if it must not. */
export function assessWorkflow(
	factoryRoot: string,
	projectRoot: string,
	config: ProjectConfig,
	revision: string,
): string | undefined {
	const current = readProjectFile(projectRoot, workflowPath);
	if (current === undefined)
		return `${workflowPath} is missing. Run setup to write it`;
	const read = readAdjustments(
		current,
		entryPointOf(factoryRoot, config, revision),
	);
	return "problem" in read
		? `${workflowPath}: ${read.problem}. Undo the edit, or delete the file and run setup`
		: undefined;
}
