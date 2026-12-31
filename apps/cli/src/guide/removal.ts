import {
	planRemoval,
	removeInstallation,
	renderRemoval,
	rulesetName,
} from "../../../../packages/installation/src/index.js";
import { type Project, pages } from "./project.js";
import { publish } from "./publish.js";
import { turnRuleOff } from "./settings.js";
import type { Walk } from "./walk.js";

const outcomes = {
	delete: "deleted",
	restore: "goes back to what it was before",
	keep: "stays, because you edited it",
	gone: "already gone",
};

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
	if (isHere) {
		const plan = planRemoval(factoryRoot, root);
		walk.show(
			plan.files
				.map(({ path, action }) => `${path}: ${outcomes[action]}`)
				.join("\n"),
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
	} else walk.say("The files are gone already. Only GitHub has to know.");
	await publish(walk, project, "Remove Software Factory");
	walk.done("The factory is out of your project and starts no more work");

	walk.heading("Step 3 of 3: What is left on GitHub");
	walk.say(
		"I leave these to you, because other projects may use them. Delete them if you don't need them any more:",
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
