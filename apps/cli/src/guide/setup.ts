import { existsSync } from "node:fs";
import { join } from "node:path";
import { credentialKind } from "../../../../adapters/claude-code/src/credential.js";
import { readResources } from "../../../../adapters/github/src/provisioning.js";
import { agentEnvironment } from "../../../../packages/distribution/src/index.js";
import {
	applyInstallation,
	manifestPath,
	planInstallation,
	renderPlan,
	rulesetName,
} from "../../../../packages/installation/src/index.js";
import { Secret } from "../../../../packages/secrets/src/index.js";
import { findMove } from "../upgrade/versions.js";
import { connectApp } from "./apps.js";
import { type Choices, openChoices, settleChoices } from "./choices.js";
import { showWhatIsLeft, takeLastStep } from "./last-step.js";
import { findNeeds } from "./permissions.js";
import {
	checkFolder,
	type Factory,
	gitIn,
	ignoredFiles,
	isOnGitHub,
	type Project,
	pages,
} from "./project.js";
import { Approval, approveTheRest, publish } from "./publish.js";
import {
	hasSecret,
	isRuleOn,
	prepareGitHub,
	saveSecret,
	turnRuleOff,
} from "./settings.js";
import { lastStep, numbers, ticketsAtStart } from "./tickets.js";
import { tryFactory } from "./trial.js";
import type { Walk } from "./walk.js";

async function connectClaude(walk: Walk, project: Project, choices: Choices) {
	const usual = "CLAUDE_API_KEY";
	const secretName = () => choices.config.credentials.providerSecret ?? usual;
	if (await hasSecret(project, agentEnvironment, secretName())) {
		walk.done(`GitHub has a Claude key, saved as ${secretName()}`);
		const answer = await walk.choose("Do you want to keep this key?", [
			{
				label: "Keep it",
				about:
					"GitHub shows nobody a saved key, so I can't look at it. Choose this if it has worked.",
				does: "keep",
			},
			{
				label: "Replace it with a new one",
				about: "If you deleted it, or are not sure that it works.",
				does: "replace",
			},
		]);
		if (answer === "keep")
			return choices.set({ "provider-secret": secretName() });
	}
	const kindOfKey = await walk.choose("How do you want to pay for the AI?", [
		{
			label: "With an API key",
			about:
				"Anthropic bills what the factory uses, and your limits from step 1 apply.",
			does: "key",
		},
		{
			label: "With a Claude subscription",
			about:
				"The factory uses the limits of your plan, together with everything else you do with Claude.",
			does: "subscription",
		},
	]);
	if (kindOfKey === "key")
		await walk.handOver(
			{
				place: "on Anthropic's website",
				steps: [
					"Make sure your account there has credit.",
					'Press "Create key", give it a name, and copy the key. It is shown only once.',
				],
				page: "https://platform.claude.com/settings/keys",
			},
			{
				done: {
					label: "I have a key",
					about: "I ask for it next, and it does not appear on the screen.",
				},
			},
		);
	else
		await walk.handOver(
			{
				steps: [
					"Run the command below, and sign in with the account of your subscription.",
					"Copy the token it prints. It is shown only once, and it works for a year.",
					"Close that window, because the token stays on its screen.",
				],
				commands: ["claude setup-token"],
			},
			{
				done: {
					label: "I have copied the token",
					about: "I ask for it next, and it does not appear on the screen.",
				},
			},
		);
	let value: Secret | undefined;
	while (!value) {
		const typed = await walk.askSecret(
			"Paste it here and press Enter. Nothing appears while you do, and that is right:",
		);
		const text = typed.replace(/\s/g, "");
		const kind = credentialKind(text);
		if (!kind) {
			walk.warn(
				text
					? `That is no complete Claude key or token. It has ${text.length} characters. A whole one starts with sk-ant- and has about 100.`
					: "Nothing arrived. In some windows, a right click pastes.",
			);
			continue;
		}
		const candidate = new Secret(text);
		const check = await walk.machine.checkCredential(candidate);
		if (check === "refused") {
			walk.warn("Anthropic does not accept this key. Please copy it again.");
			continue;
		}
		if (check === "works") walk.done("Anthropic accepts this key");
		else if (kind === "subscription")
			walk.say(
				"It looks complete. Only the first ticket can show whether it works.",
			);
		else
			walk.warn(
				"Anthropic did not answer, so I could not try the key. The first ticket will show whether it works.",
			);
		value = candidate;
	}
	await saveSecret(walk, project, {
		environment: agentEnvironment,
		name: secretName(),
		value,
	});
	await choices.set({ "provider-secret": secretName() });
}

/** Work that costs money must not start because somebody forgot a ticket. */
async function askAboutTickets(walk: Walk, project: Project, choices: Choices) {
	for (;;) {
		const { goesOn, untouched } = await ticketsAtStart(project, choices.config);
		if (untouched.length)
			walk.say(
				`Nobody has told the factory to work on these open tickets yet, so it leaves them alone: ${numbers(untouched)}. Somebody does that by adding the label ready-for-agent.`,
			);
		if (!goesOn.length) return;
		walk.warn(
			`These open tickets are approved or already under way: ${numbers(goesOn)}. Once the factory's files are on ${project.branch}, it goes on with them by itself, and that costs money.`,
		);
		if (
			await walk.confirm("May the factory work on them?", {
				yes: "go on with them, within my limits",
				no: "I want to close them first",
			})
		)
			return;
		await walk.handOver(
			{
				steps: [`Close these tickets: ${numbers(goesOn)}.`],
				page: pages(project).issues,
			},
			{
				done: {
					label: "I have closed them",
					about: "I look again which tickets are open.",
				},
			},
		);
	}
}

const actionNames = {
	create: "new",
	update: "changed",
	unchanged: "stays",
	conflict: "conflict",
};

async function writeFiles(
	walk: Walk,
	project: Project,
	choices: Choices,
	factory: Factory,
) {
	const input = () => ({
		factoryRoot: factory.root,
		factoryRevision: factory.revision,
		projectRoot: project.root,
		choices: choices.config,
	});
	await walk.untilFixed(async () => {
		const conflicts = planInstallation(input()).files.flatMap((file) =>
			file.action === "conflict" ? [`${file.path}: ${file.reason}.`] : [],
		);
		return conflicts.length
			? {
					text: `The factory needs these files, but something else is there. ${conflicts.join(" ")}`,
					steps: [
						"Move each of these files somewhere else, or undo what was changed in it.",
						"Commit that.",
					],
				}
			: undefined;
	});
	const plan = planInstallation(input());
	const paths = [...plan.files.map(({ path }) => path), manifestPath];
	await walk.untilFixed(async () => {
		const ignored = await ignoredFiles(project, paths);
		return ignored.length
			? {
					text: `Git ignores ${ignored.join(", ")}, so the factory would arrive incomplete.`,
					steps: [
						"Change your .gitignore so that Git takes these files.",
						"Commit and push that.",
					],
				}
			: undefined;
	});
	await checkFolder(walk, project);
	const approval = new Approval();
	await approveTheRest(walk, project, approval);
	const isWritten =
		plan.mode === "installed" &&
		plan.files.every(({ action }) => action === "unchanged");
	if (!isWritten) {
		walk.say("These files go into your project:");
		walk.show(
			[
				...plan.files.map(
					({ path, action }) => `${actionNames[action].padEnd(9)}${path}`,
				),
				`${"".padEnd(9)}${manifestPath}, which records them for a removal`,
			].join("\n"),
		);
		const more = await approval.include(walk, project);
		walk.say(
			more
				? "First I write them, and commit only the factory's files. No key is in them."
				: `I write them, commit only the factory's files, and push the commit to GitHub. No key is in them.`,
		);
		if (
			!(await walk.approve(`Should I do that${more}?`, {
				yes: "put the files into my project",
				no: "write nothing, and stop the guide here",
				details: () => renderPlan(plan),
			}))
		)
			walk.stop("Nothing was written to your project.");
		applyInstallation(input(), plan.digest);
		for (const path of paths) approval.files.add(path);
	}
	await publish(walk, project, "Set up Software Factory", approval);
	for (const path of paths)
		if (!(await isOnGitHub(project, path)))
			throw Error(
				`${path} did not arrive on ${project.branch}. The factory needs it there.`,
			);
	choices.forgetDraft();
	walk.done(`The factory's files are on ${project.branch}`);
}

/** What each step is for, and what it asks of somebody who sees it first. */
const stages = [
	{
		title: "Choose how the factory works",
		yours:
			"Look at my suggestion, and change what you like. Nothing happens yet.",
	},
	{
		title: "Prepare your repository on GitHub",
		yours: "Say yes to the list that I show you. I do the rest.",
	},
	{
		title: "The engineering App, for the agents that write code",
		yours:
			"Create an App on GitHub's website with a form that I fill in, and give me its key file. If you have one already, you can use it again.",
	},
	{
		title: "The review App, for the agents that review code",
		yours: "The same as in the step before, for a second App.",
	},
	{
		title: "Your Claude key",
		yours: "Get a key on Anthropic's website, and paste it here.",
	},
	{
		title: "Put the factory into your project",
		yours: "Say yes to the files that I show you. I send them to GitHub.",
	},
	{
		title: "Try it",
		yours: "Say yes to a test. It shows whether everything fits together.",
	},
	{
		title: lastStep,
		yours:
			"Choose whether the factory starts a first small ticket. You can also do that another day.",
	},
];

export async function setUp(walk: Walk, project: Project, factory: Factory) {
	// An older copy must not take a project back, and not after half of the steps.
	const move = existsSync(join(project.root, manifestPath))
		? await findMove(
				{ ...factory, git: gitIn(walk.machine, factory.root) },
				project.root,
			)
		: undefined;
	const progress: Progress = { step: 0, isUntested: false };
	try {
		await goThrough(walk, project, factory, move, progress);
	} catch (error) {
		// Somebody who sees only the last message would think that all is lost.
		const { step, isUntested } = progress;
		const done = isUntested ? step - 2 : step - 1;
		if (done > 0)
			walk.say(
				`${
					done === 1
						? "Step 1 is done and stays"
						: `Steps 1 ${done === 2 ? "and" : "to"} ${done} are done and stay`
				} that way. ${isUntested ? "The test in step 7 did not run. " : ""}The guide ended in step ${step}: ${stages[step - 1]?.title}.`,
			);
		throw error;
	}
}

/** How far a walk is. Without the test, step 7 is not done, and step 8 can follow. */
type Progress = { step: number; isUntested: boolean };

async function goThrough(
	walk: Walk,
	project: Project,
	factory: Factory,
	move: Awaited<ReturnType<typeof findMove>>,
	progress: Progress,
) {
	const { repository } = project;
	/** Begins a step, and says what it asks of the person if that is not as usual. */
	const start = (step: number, yours?: string) => {
		progress.step = step;
		const stage = stages[step - 1];
		walk.heading(`Step ${step} of ${stages.length}: ${stage?.title}`);
		walk.say(`What you do here: ${yours ?? stage?.yours}`);
	};
	/** For a step whose result is there, at least in part. */
	const again = (found: unknown) =>
		found
			? "You were here before. Go on with what you have, or choose something else."
			: undefined;
	const choices = await openChoices(walk, project, factory.root);

	start(1);
	walk.say(
		choices.isResumed
			? "These are your choices from last time:"
			: "This is what I suggest for your project:",
	);
	await settleChoices(walk, project, choices, factory.root);

	start(2);
	const { actionsEnabled } = await readResources(project.client);
	if (!actionsEnabled)
		await walk.untilFixed(async () =>
			(await readResources(project.client)).actionsEnabled
				? undefined
				: {
						text: "GitHub Actions is off in this repository. The factory runs there.",
						steps: ['Choose "Allow all actions", and save.'],
						page: `https://github.com/${repository}/settings/actions`,
					},
		);
	if (!(await isOnGitHub(project)))
		await turnRuleOff(
			walk,
			project,
			`The rule "${rulesetName}" is on, and it has to be off for the setup. It waits for a factory that is not there yet, so it would block everything. It stays off for now, and I offer to turn it on again once a ticket has worked.`,
		);
	await prepareGitHub(walk, project, choices.config);
	const needs = await findNeeds(walk, project, move, choices.config);

	start(3, again(choices.config.identities.engineering));
	walk.say(
		"The factory acts on GitHub through two Apps that belong to you: the engineering App and the review App. This step is about the engineering App. It opens the pull requests for the agents that write code, such as the General Engineer and the TypeScript Engineer, and looks after the tickets.",
	);
	await connectApp(walk, project, choices, "engineering", needs.engineering);

	const reviews = choices.config.autonomyLevel >= 3;
	if (reviews) {
		start(4, again(choices.config.identities.review));
		walk.say(
			"This step is about the review App. It publishes the reviews of the agents that check the code, such as the Code Reviewer and the Security Engineer. It has to be a second App, because GitHub does not let the author of a pull request approve it.",
		);
		await connectApp(walk, project, choices, "review", needs.review);
	} else
		start(
			4,
			"Nothing. You chose that the factory does not review, so it needs no review App.",
		);

	start(5, again(choices.config.credentials.providerSecret));
	walk.say("The agents work with Claude, and need a key of yours for it.");
	await connectClaude(walk, project, choices);

	start(6);
	await askAboutTickets(walk, project, choices);
	await writeFiles(walk, project, choices, factory);

	start(7);
	let isRuleActive = false;
	if (reviews) {
		await prepareGitHub(walk, project, choices.config);
		isRuleActive = await isRuleOn(project);
	}
	if (isRuleActive)
		walk.say(
			`The rule "${rulesetName}" is on, so nobody can merge before the factory is done.`,
		);
	else if (reviews)
		walk.say(
			`The rule "${rulesetName}" is a setting on GitHub. While it is on, nobody can merge a pull request before the factory has checked it. It stays off for now, so you have nothing to do there yet. I offer to turn it on when your first ticket has worked.`,
		);
	const passed = await tryFactory(walk, project, choices.config);

	if (passed === undefined) {
		progress.isUntested = true;
		walk.warn(
			"The test did not run, so nobody knows yet whether the saved keys of the Apps work.",
		);
	}
	let left: string[] = [];
	if (passed !== false) {
		start(8);
		left = await takeLastStep(walk, project, factory);
	}

	if (passed === false) {
		walk.heading("Almost there: only the test is left");
		walk.done(
			"Steps 1 to 6 are finished, and the factory's files are in place",
		);
		if (isRuleActive) walk.done(`The rule "${rulesetName}" is on`);
		walk.warn(
			"The test has not passed yet, so the factory can't work on tickets",
		);
		walk.say(
			"Start this guide again when that is fixed, and keep everything as it is until step 7. After the test passes, I help you with your first ticket.",
		);
	} else {
		walk.heading("Your software factory is set up");
		showWhatIsLeft(walk, left);
	}
	walk.say(
		"Start this guide again whenever you want to check the setup, change it or remove the factory.",
	);
}
