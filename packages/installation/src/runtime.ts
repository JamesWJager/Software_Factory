import { join } from "node:path";
import { loadProjectConfig } from "../../config/src/index.js";
import {
	assessEntryPoint,
	readRelease,
	workflowPath,
} from "../../distribution/src/index.js";
import { readProjectFile } from "./files.js";
import { configPath, lockPath } from "./manifest.js";
import { planInstallation } from "./plan.js";

/**
 * Says why this runtime must not work on a project: the project pinned another
 * one, approved other agents or skills, or its workflow lets credentials out.
 * It runs before anything else does, with no credentials of its own.
 */
export function verifyRuntime(input: {
	factoryRoot: string;
	projectRoot: string;
	/** The commit the workflow pinned, which is where the runtime came from. */
	revision: string;
	entryPoint: number;
	node?: string;
}): string[] {
	const { factoryRoot, projectRoot, revision, entryPoint } = input;
	const { node = process.versions.node } = input;
	const release = readRelease(factoryRoot);
	const problems: string[] = [];
	if (entryPoint !== release.entryPoint)
		problems.push(
			`The workflow uses entry point ${entryPoint}, and this runtime needs ${release.entryPoint}. Run setup to update it`,
		);
	if (Number.parseInt(node, 10) < release.node)
		problems.push(`Node ${release.node} or later is needed, not ${node}`);
	if (!/^[a-f0-9]{40}$/.test(revision))
		return [...problems, "The factory must be pinned to a full commit"];
	try {
		const config = loadProjectConfig(join(projectRoot, configPath));
		const plan = planInstallation({
			factoryRoot,
			factoryRevision: revision,
			projectRoot,
			choices: config,
		});
		const lock = plan.files.find((file) => file.path === lockPath);
		if (lock?.action !== "unchanged")
			problems.push(
				`${lockPath} does not fit this factory revision, the configuration or the project's own agents and skills. Run setup to update it`,
			);
		const workflow = readProjectFile(projectRoot, workflowPath);
		problems.push(
			...(workflow === undefined
				? [`${workflowPath} is missing`]
				: assessEntryPoint(workflow, { release, revision, config }).map(
						(problem) => `${workflowPath}: ${problem}`,
					)),
		);
	} catch (error) {
		problems.push(error instanceof Error ? error.message : String(error));
	}
	return problems;
}
