import { workflowPath } from "../../../../packages/distribution/src/index.js";
import {
	manifestPath,
	planRemoval,
	removeInstallation,
	renderRemoval,
	rulesetName,
} from "../../../../packages/installation/src/index.js";
import { checkFolder, isOnGitHub, type Project, pages } from "./project.js";
import { Approval, approveTheRest, publish } from "./publish.js";
import { turnRuleOff } from "./settings.js";
import type { Walk } from "./walk.js";

const outcomes = {
	delete: "deleted",
	restore: "goes back to what it was before",
	keep: "stays, because you edited it",
	gone: "already gone",
};

/** The last step: what only the owner should decide about. */
function showWhatStays(walk: Walk, project: Project) {
	walk.say(
		"This stays on GitHub, because other projects may use it. Delete it there if you don't need it any more:",
	);
	const { environments, apps, rules, variables } = pages(project);
	walk.list([
		`Your keys, in the environments factory-trusted and factory-agents. Deleting an environment deletes its keys: ${environments}`,
		`The engineering App and the review App: ${apps}`,
		`The rule "${rulesetName}": ${rules}`,
		`The switches. One that is not true would also stop the factory if you set it up again: ${variables}`,
		"The labels of the factory. They do nothing by themselves.",
	]);
	walk.say("To set the factory up again, start this guide again.");
}

/** Says what became of the factory, by what GitHub has now. */
export async function finishRemoval(walk: Walk, project: Project) {
	const { branch } = project;
	if (await isOnGitHub(project))
		throw Error(`The removal did not arrive on ${branch}. Start again.`);
	if (await isOnGitHub(project, workflowPath))
		walk.warn(
			`${workflowPath} is still on ${branch}, so the factory can go on starting. Delete it there to stop that.`,
		);
	else walk.done("The factory is out of your project and starts no more work");
	walk.heading("What is left on GitHub");
	showWhatStays(walk, project);
}

/** Takes the factory out again. `isHere` is false when only the push is left. */
export async function remove(
	walk: Walk,
	project: Project,
	factoryRoot: string,
	isHere: boolean,
) {
	const { root } = project;
	walk.heading("Step 1 of 2: Free your default branch");
	await turnRuleOff(
		walk,
		project,
		`The rule "${rulesetName}" is on, and it has to be off before the factory goes. Without the factory nobody reports the check it waits for, so nobody could merge anything any more. It stays off afterwards.`,
	);
	walk.done("No rule waits for the factory");

	walk.heading("Step 2 of 2: Take the files out of your project");
	await checkFolder(walk, project);
	const approval = new Approval();
	await approveTheRest(walk, project, approval);
	if (isHere) {
		const plan = planRemoval(factoryRoot, root);
		walk.list(
			plan.files.map(({ path, action }) => `${path}: ${outcomes[action]}`),
		);
		if (plan.files.some(({ starts }) => starts))
			walk.warn(
				"The workflow that stays can go on starting the factory. Delete it yourself to stop that.",
			);
		const more = await approval.include(walk, project);
		walk.say(
			`I commit only the factory's files${more ? "" : ", and push the commit to GitHub"}. Your issues, other pull requests and all other files stay as they are.`,
		);
		if (
			!(await walk.approve(`Should I do that${more}?`, {
				yes: "take the factory out of this project",
				no: "keep the factory, and stop the guide here",
				details: () => renderRemoval(plan),
			}))
		)
			walk.stop("Nothing was removed.");
		removeInstallation(factoryRoot, root, plan.digest);
		for (const { path } of plan.files) approval.files.add(path);
		approval.files.add(manifestPath);
	}
	await publish(walk, project, "Remove Software Factory", approval);
	await finishRemoval(walk, project);
}
