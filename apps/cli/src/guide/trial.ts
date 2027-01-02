import { z } from "zod";
import {
	type IdentityName,
	lackingIn,
} from "../../../../adapters/github/src/auth.js";
import { GitHubError } from "../../../../adapters/github/src/http.js";
import type { ProjectConfig } from "../../../../packages/config/src/index.js";
import { masterSwitch } from "../../../../packages/switches/src/index.js";
import { permissionSteps } from "./permissions.js";
import { type Project, pages } from "./project.js";
import { causeOf, latestRun, type Run, runsPath } from "./runs.js";
import {
	isFactoryOff,
	numbers,
	ticketsAtStart,
	warnUnseen,
} from "./tickets.js";
import type { Task, Walk } from "./walk.js";

/** What to do about a cause that the guide knows, in the person's words. */
function remedyFor(
	cause: string,
	project: Project,
	{ identities }: ProjectConfig,
): (Task & { text: string }) | undefined {
	const page = pages(project).apps;
	const appOf = (name: IdentityName) => identities[name]?.appId ?? 0;
	const lacking = lackingIn(cause);
	if (lacking)
		return {
			text: `Your ${lacking.identity} App is not allowed to do its part yet. It needs: ${lacking.permissions}.`,
			steps: permissionSteps(appOf(lacking.identity), lacking.permissions),
			page,
		};
	const [, name, state] =
		/The (engineering|review) App is (not installed|suspended) on /.exec(
			cause,
		) ?? [];
	if (!name) return undefined;
	const app = `App ${appOf(name as IdentityName)}`;
	return {
		text: `Your ${name} App is ${state} on ${project.repository}.`,
		steps: [
			`Press "Edit" beside ${app}, then "Install App" on the left. Press "Install", or the gear if it is installed elsewhere already.`,
			state === "suspended"
				? "Scroll down, and end the suspension."
				: `Choose "Only select repositories", pick ${project.repository} and save.`,
		],
		page,
	};
}

/** Starts the factory once, which signs in with both Apps on GitHub's side. */
async function run(walk: Walk, project: Project): Promise<Run | undefined> {
	const { client, branch, repository } = project;
	const { machine } = walk;
	const latest = () => latestRun(project, "event=workflow_dispatch");
	const before = (await latest())?.id ?? 0;
	for (let attempt = 1; ; attempt++) {
		try {
			await client.send(
				"POST",
				`${runsPath}/dispatches`,
				{ ref: branch },
				z.unknown(),
			);
			break;
		} catch (error) {
			// GitHub needs a moment to notice a new workflow.
			const isEarly =
				error instanceof GitHubError &&
				["not-found", "invalid"].includes(error.kind);
			if (!isEarly) throw error;
			if (attempt === 12) {
				walk.warn(`GitHub did not start the test: ${error.message}`);
				return undefined;
			}
			await machine.wait(5_000);
		}
	}
	walk.say(
		"Started. This takes a minute or two. I wait for it, and you have nothing to do.",
	);
	for (let look = 0; look < 90; look++) {
		await machine.wait(10_000);
		const found = await latest();
		if (found && found.id > before && found.status === "completed")
			return found;
	}
	walk.warn("It has not ended after 15 minutes. You can follow it here:");
	walk.show(`https://github.com/${repository}/actions`);
	return undefined;
}

/**
 * Says why the test failed and what to do. Answers whether to try it again.
 * Nothing that worked before it is lost, and somebody who sees a red test at the
 * very end has to hear that.
 */
async function explainFailure(
	walk: Walk,
	project: Project,
	config: ProjectConfig,
	{ id, html_url: address }: Run,
) {
	const { repository } = project;
	const cause = await causeOf(walk, project, id);
	const remedy =
		cause === undefined ? undefined : remedyFor(cause, project, config);
	walk.warn(
		remedy
			? `The test did not pass, and I know why. ${remedy.text}`
			: cause
				? `The test did not pass. The factory says: ${cause}`
				: "The test did not pass, and GitHub does not show me why.",
	);
	walk.say(
		"Your setup is not lost. Everything up to step 6 is done and stays: your choices, the settings on GitHub, the keys and the files. Only this last check is missing, and you can repeat it as often as you like.",
	);
	const actions = pages(project).actions;
	const page = new RegExp(
		`^https://github\\.com/${repository}/actions/runs/\\d+$`,
		"i",
	).test(address)
		? address
		: actions;
	const answer = await walk.handOver(
		remedy ?? {
			steps: [
				"Open the red step on the page. It says what went wrong.",
				"If it is about a key, a secret or an App: choose to do it later here, start this guide again, and replace that one in step 3, 4 or 5.",
			],
			page,
		},
		{
			done: {
				label: "I have done it. Try the test again",
				about: "I ask you once more before I start it.",
			},
			others: [
				{
					label: "Do it later",
					about: "The guide ends here. Start it again, and it comes back here.",
					does: "later",
				},
			],
		},
	);
	return answer === "done";
}

/** A factory that is turned off ends its test at once, which shows nothing. */
async function isTurnedOff(walk: Walk, project: Project) {
	const isOff = await isFactoryOff(project);
	if (isOff === undefined)
		warnUnseen(walk, project, "the test passes without showing anything");
	if (!isOff) return false;
	walk.warn(
		`The factory is turned off, so I can't test it: the variable ${masterSwitch} is not true. Set it to true when the factory may work again, and start this guide once more:`,
	);
	walk.show(pages(project).variables);
	return true;
}

/**
 * Says what the test starts, and runs it after a yes, until it passes or the
 * person leaves it. Nothing when it did not run.
 */
export async function tryFactory(
	walk: Walk,
	project: Project,
	config: ProjectConfig,
): Promise<boolean | undefined> {
	if (await isTurnedOff(walk, project)) return undefined;
	for (let passed: false | undefined; ; passed = false) {
		const { goesOn, untouched } = await ticketsAtStart(project, config);
		walk.say(
			goesOn.length
				? `The test starts the factory once. It also goes on with these tickets, and that costs money: ${numbers(goesOn)}.`
				: `The test starts the factory once. ${
						untouched.length
							? `Nobody's approval counts for ${numbers(untouched)}, so no agent starts there.`
							: "No ticket is waiting."
					} It signs in with its Apps and runs no AI, so it costs nothing but a minute or two of GitHub Actions.`,
		);
		const isWanted = await walk.confirm("Should I start it?", {
			yes: goesOn.length
				? "start it, and go on with those tickets"
				: "start the test",
			no: "leave the test out for now",
		});
		if (!isWanted) return passed;
		const ended = await run(walk, project);
		if (!ended) return false;
		if (ended.conclusion === "success") {
			walk.done("The factory started on GitHub and signed in with its Apps");
			return true;
		}
		if (!(await explainFailure(walk, project, config, ended))) return false;
	}
}
