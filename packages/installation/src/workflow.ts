import {
	readAdjustments,
	readCompatibility,
	renderEntryPoint,
	workflowPath,
} from "../../distribution/src/index.js";
import { readProjectFile } from "./files.js";

/** What setup would write, keeping the project's own time limits if it can. */
export function proposeWorkflow(
	factoryRoot: string,
	revision: string,
	current: string | undefined,
): { content: string; isOurs: boolean } {
	const compatibility = readCompatibility(factoryRoot);
	const pinned = /runtime@([a-f0-9]{40})\b/.exec(current ?? "")?.[1];
	const read =
		current !== undefined && pinned !== undefined
			? readAdjustments(current, { compatibility, revision: pinned })
			: undefined;
	if (!read || "problem" in read)
		return {
			content: renderEntryPoint({ compatibility, revision }),
			isOurs: false,
		};
	return {
		// Comments and formatting stay until there is something to change.
		content:
			pinned === revision && current !== undefined
				? current
				: renderEntryPoint({ compatibility, revision }, read.adjustments),
		isOurs: true,
	};
}

/** Says why a project's workflow must not run this revision, if it must not. */
export function assessWorkflow(
	factoryRoot: string,
	projectRoot: string,
	revision: string,
): string | undefined {
	const current = readProjectFile(projectRoot, workflowPath);
	if (current === undefined)
		return `${workflowPath} is missing. Run setup to write it`;
	const compatibility = readCompatibility(factoryRoot);
	const read = readAdjustments(current, { compatibility, revision });
	return "problem" in read
		? `${workflowPath}: ${read.problem}. Undo the edit, or delete the file and run setup`
		: undefined;
}
