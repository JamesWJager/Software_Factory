import { existsSync } from "node:fs";
import { join } from "node:path";
import { workflowPath } from "../../../../packages/distribution/src/index.js";
import {
	lockPath,
	manifestPath,
} from "../../../../packages/installation/src/index.js";
import { showWhatIsLeft, takeLastStep } from "./last-step.js";
import type { Machine } from "./machine.js";
import {
	checkFactory,
	checkFolder,
	findProject,
	isOnGitHub,
} from "./project.js";
import { finishPullRequest } from "./publish.js";
import { finishRemoval, remove } from "./removal.js";
import { type Factory, setUp } from "./setup.js";
import type { Terminal } from "./terminal.js";
import { lastStepChoice } from "./tickets.js";
import { createWalk } from "./walk.js";

/**
 * Walks a person through setting the factory up or removing it. Each step first
 * looks at what is there, so a walk that was stopped goes on where it ended. It
 * uses the same plans as the other commands, and the same yes to each of them.
 */
export async function guide(input: {
	terminal: Terminal;
	machine: Machine;
	factory: Factory;
	project: string | undefined;
}) {
	const { machine, factory } = input;
	const walk = createWalk(input.terminal, machine);
	walk.heading("Software Factory");
	walk.say(
		"I walk you through this one step at a time, and ask before I create, change or delete anything. You can stop with Ctrl+C whenever you like. Start again later, and I go on where we stopped.",
	);

	walk.heading("First, a look at this computer and your project");
	const { project, token } = await findProject(
		walk,
		factory.root,
		input.project,
	);
	walk.done(
		`${project.repository} in ${project.root}, and you can change its settings`,
	);
	await checkFactory(walk, factory.root, factory.revision, token);
	const wasRemoved = await finishPullRequest(walk, project);
	await checkFolder(walk, project);
	walk.done("Your folder is clean and up to date with GitHub");
	if (wasRemoved) {
		walk.heading("The removal is merged");
		return finishRemoval(walk, project);
	}

	const has = (path: string) => existsSync(join(project.root, path));
	if (!has(manifestPath) && (await isOnGitHub(project))) {
		// It is in a commit already, or everything it takes away is gone.
		const record = await project.git.run(
			...["cat-file", "-e", `HEAD:${manifestPath}`],
		);
		if (record.code !== 0 || ![lockPath, workflowPath].some(has)) {
			walk.say("You were taking the factory out of this project.");
			return remove(walk, project, factory.root, false);
		}
		await walk.untilFixed(async () =>
			has(manifestPath)
				? undefined
				: {
						text: `${manifestPath} is missing here. It says which files belong to the factory, so I need it.`,
						commands: [
							`cd "${project.root}"`,
							`git checkout HEAD -- ${manifestPath}`,
						],
					},
		);
	}
	const isHere = has(manifestPath);
	if (isHere) {
		const answer = await walk.choose(
			"This project already has the factory's files. What do you want to do?",
			[
				"Go through the setup, to finish, check or change it",
				"Remove the factory from this project",
				...((await isOnGitHub(project)) ? [lastStepChoice] : []),
			],
		);
		if (answer === 1) return remove(walk, project, factory.root, true);
		if (answer === 2) {
			walk.heading("Your first ticket and the merge rule");
			return showWhatIsLeft(
				walk,
				await takeLastStep(walk, project, factory.root),
			);
		}
	}
	return setUp(walk, project, factory);
}
