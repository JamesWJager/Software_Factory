import { workflowPath } from "../../../../packages/distribution/src/index.js";
import {
	planRemoval,
	removeInstallation,
	renderRemoval,
	rulesetName,
} from "../../../../packages/installation/src/index.js";
import { checkFolder, isOnGitHub, type Project, pages } from "./project.js";
import { publish, unpublished } from "./publish.js";
import { turnRuleOff } from "./settings.js";
import type { Walk } from "./walk.js";

const outcomes = {
	delete: "deleted",
	restore: "goes back to what it was before",
	keep: "stays, because you edited it",
	gone: "already gone",
};

/** The last step: what only the owner should decide about. */
export function showWhatStays(walk: Walk, project: Project) {
	walk.say(
		"This stays on GitHub, because other projects may use it. Delete it there if you don't need it any more:",
	);
	const { environments, apps, rules } = pages(project);
	walk.steps([
		`Your keys, in the environments factory-trusted and factory-agents. Deleting an environment deletes its keys: ${environments}`,
		`The two Apps: ${apps}`,
		`The rule "${rulesetName}": ${rules}`,
		"The labels of the factory. They do nothing by themselves.",
	]);
	walk.say("To set the factory up again, start this guide again.");
}

/** Takes the factory out again. `isHere` is false when only the push is left. */
export async function remove(
	walk: Walk,
	project: Project,
	factoryRoot: string,
	isHere: boolean,
) {
	const { root, branch } = project;
	walk.heading("Step 1 of 3: Free your default branch");
	await turnRuleOff(
		walk,
		project,
		"Without the factory nobody reports the check it waits for, so nobody could merge anything any more.",
	);
	walk.done("No rule waits for the factory");

	walk.heading("Step 2 of 3: Take the files out of your project");
	await checkFolder(walk, project);
	const { files } = await unpublished(project);
	if (isHere) {
		const plan = planRemoval(factoryRoot, root);
		walk.list(
			plan.files.map(
				({ path, action }) =>
					`${path}: ${outcomes[action]}${action === "keep" && files.includes(path) ? ". Your latest change to it goes into the commit too" : ""}`,
			),
		);
		if (plan.files.some(({ starts }) => starts))
			walk.warn(
				"The workflow that stays can go on starting the factory. Delete it yourself to stop that.",
			);
		walk.say(
			`I commit only this, and push the commit to ${branch}. Your issues, pull requests and all other files stay as they are.`,
		);
		if (!(await walk.approve("Should I do that?", () => renderRemoval(plan))))
			walk.stop("Nothing was removed.");
		removeInstallation(factoryRoot, root, plan.digest);
	} else {
		walk.say(
			`The files are gone here, but ${branch} on GitHub still has them.`,
		);
		if (files.length) walk.list(files);
		if (
			!(await walk.confirm(
				`Should I commit the removal and push it to ${branch}?`,
			))
		)
			walk.stop("Nothing was pushed.");
	}
	await publish(walk, project, "Remove Software Factory");
	if (await isOnGitHub(project, workflowPath))
		walk.warn(
			`${workflowPath} is still on ${branch}, so the factory can go on starting. Delete it there to stop that.`,
		);
	else walk.done("The factory is out of your project and starts no more work");

	walk.heading("Step 3 of 3: What is left on GitHub");
	showWhatStays(walk, project);
}
