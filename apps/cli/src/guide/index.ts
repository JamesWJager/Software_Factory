import { existsSync } from "node:fs";
import { join } from "node:path";
import { manifestPath } from "../../../../packages/installation/src/index.js";
import type { Machine } from "./machine.js";
import {
	checkFactory,
	checkFolder,
	findProject,
	isOnGitHub,
} from "./project.js";
import { finishPullRequest } from "./publish.js";
import { remove } from "./removal.js";
import { type Factory, setUp } from "./setup.js";
import type { Terminal } from "./terminal.js";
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
	await finishPullRequest(walk, project);
	await checkFolder(walk, project);

	const isHere = existsSync(join(project.root, manifestPath));
	if (!isHere && (await isOnGitHub(project))) {
		walk.say("You were taking the factory out of this project. Let's finish.");
		return remove(walk, project, factory.root, false);
	}
	if (isHere) {
		const answer = await walk.choose(
			"This project already has the factory's files. What do you want to do?",
			[
				"Go through the setup, to finish, check or change it",
				"Remove the factory from this project",
			],
		);
		if (answer === 1) return remove(walk, project, factory.root, true);
	}
	return setUp(walk, project, factory);
}
