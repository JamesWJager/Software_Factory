import { z } from "zod";
import { credentialKind } from "../../../../adapters/claude-code/src/credential.js";
import { GitHubError } from "../../../../adapters/github/src/http.js";
import { authorizationReader } from "../../../../adapters/github/src/issues.js";
import {
	isRefusal,
	readResources,
} from "../../../../adapters/github/src/provisioning.js";
import { readVariable } from "../../../../adapters/github/src/variables.js";
import { clearingLabel } from "../../../../packages/contracts/src/index.js";
import {
	agentEnvironment,
	workflowPath,
} from "../../../../packages/distribution/src/index.js";
import {
	applyInstallation,
	manifestPath,
	planInstallation,
	renderPlan,
	rulesetName,
} from "../../../../packages/installation/src/index.js";
import type { TicketState } from "../../../../packages/lifecycle/src/index.js";
import { Secret } from "../../../../packages/secrets/src/index.js";
import { masterSwitch } from "../../../../packages/switches/src/index.js";
import { connectApp } from "./apps.js";
import { type Choices, openChoices, settleChoices } from "./choices.js";
import {
	checkFolder,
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
import type { Walk } from "./walk.js";

export type Factory = { root: string; revision: string };

async function connectClaude(walk: Walk, project: Project, choices: Choices) {
	const usual = "CLAUDE_API_KEY";
	const secretName = () => choices.config.credentials.providerSecret ?? usual;
	if (await hasSecret(project, agentEnvironment, secretName())) {
		walk.done(`GitHub has a Claude key, saved as ${secretName()}`);
		walk.say(
			"GitHub shows nobody a saved key, so I can't look at it. If you are not sure that it works, replace it.",
		);
		const isReplaced = await walk.orType(
			"Press Enter to keep it, or type replace for a new one:",
			"replace",
		);
		if (!isReplaced) return choices.set({ "provider-secret": secretName() });
	}
	/** A key that was pasted before the question for it. */
	let early = "";
	const answer = await walk.choose("How do you want to pay for the AI?", [
		"With an API key. Anthropic bills what the factory uses",
		"With a Claude subscription. The factory then uses your plan's limits",
	]);
	if (answer === 0) {
		walk.steps([
			'Press "Create key", give it a name, and copy the key. It is shown only once.',
			"Make sure your account there has credit.",
		]);
		const page = "https://platform.claude.com/settings/keys";
		walk.say();
		walk.say("Your API keys:");
		walk.show(page);
		// Many paste a key right here, so nothing that is typed appears.
		early = await walk.askSecret(
			"Press Enter to open it in your browser, or paste a key you already have. Nothing appears while you do:",
		);
		if (!early.trim()) walk.machine.open(page);
	} else {
		walk.steps([
			"In another window, run the command below and sign in with the account of your subscription.",
			"Copy the token it prints. It is shown only once, and it works for a year.",
			"Close that window afterwards, because the token stays on its screen.",
		]);
		walk.show("claude setup-token");
	}
	let value: Secret | undefined;
	while (!value) {
		const typed =
			early.trim() ||
			(await walk.askSecret(
				"Paste it here and press Enter. Nothing appears while you do:",
			));
		early = "";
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

/** States in which the factory goes on with a ticket by itself. */
const underway: TicketState[] = [
	"ready-for-agent",
	"blocked",
	"in-progress",
	"in-review",
	"needs-rework",
	"needs-approval",
	"ready-to-merge",
	"verifying",
];
const numbers = (tickets: number[]) =>
	tickets.map((number) => `#${number}`).join(", ");

/**
 * Open tickets the factory finds when it starts: those it goes on with, which
 * costs money, and new ones that nobody has approved, which start no agent.
 */
async function ticketsAtStart({ client }: Project, { config }: Choices) {
	const issue = z.object({
		number: z.number(),
		labels: z.array(z.object({ name: z.string() })),
		pull_request: z.unknown().optional(),
	});
	const withLabel = async (state: TicketState) =>
		(await client.list(`/issues?state=open&labels=${state}`, issue))
			.filter(
				(found) =>
					!found.pull_request &&
					found.labels.some(({ name }) => name === state),
			)
			.map(({ number }) => number);
	const inOrder = (found: Iterable<number>) =>
		[...new Set(found)].sort((a, b) => a - b);
	// An approval can be older than the last words of a ticket. The factory then
	// asks again, but this warns about it all the same.
	const approval = authorizationReader(client, {
		isOwn: ({ type }) => type === "Bot",
		viaApps: config.authorization?.viaApps,
	});
	const goesOn = new Set((await Promise.all(underway.map(withLabel))).flat());
	const untouched: number[] = [];
	for (const number of await withLabel("needs-triage"))
		if (goesOn.has(number)) continue;
		else if (await approval(number)) goesOn.add(number);
		else untouched.push(number);
	return { goesOn: inOrder(goesOn), untouched: inOrder(untouched) };
}

/** Work that costs money must not start because somebody forgot a ticket. */
async function askAboutTickets(walk: Walk, project: Project, choices: Choices) {
	for (;;) {
		const { goesOn, untouched } = await ticketsAtStart(project, choices);
		if (untouched.length)
			walk.say(
				`These open tickets have no approval that counts, so no agent starts on them: ${numbers(untouched)}. Somebody gives it by adding the label ready-for-agent.`,
			);
		if (!goesOn.length) return;
		walk.warn(
			`These open tickets are approved or already under way: ${numbers(goesOn)}. Once the factory's files are on ${project.branch}, it goes on with them by itself, and that costs money.`,
		);
		walk.say(
			`If you don't want that, close them first: ${pages(project).issues}`,
		);
		if (await walk.confirm("May the factory work on them?")) return;
		await walk.pause("Close them now, and press Enter when that is done.");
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
					text: "The factory needs these files, but something else is there. Move or undo them, and commit that.",
					steps: conflicts,
				}
			: undefined;
	});
	const plan = planInstallation(input());
	const paths = [...plan.files.map(({ path }) => path), manifestPath];
	await walk.untilFixed(async () => {
		const ignored = await ignoredFiles(project, paths);
		return ignored.length
			? {
					text: `Git ignores ${ignored.join(", ")}, so the factory would arrive incomplete. Change your .gitignore so that Git takes these files, then commit and push that.`,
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
		walk.say(
			`I write them, commit only the factory's files, and push the commit to ${project.branch}. No key is in them.`,
		);
		if (!(await walk.approve("Should I do that?", () => renderPlan(plan))))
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

const runsSchema = z.object({
	workflow_runs: z.array(
		z.object({
			id: z.number(),
			status: z.string(),
			conclusion: z.string().nullable(),
			html_url: z.string(),
		}),
	),
});

/** Starts the factory once, which signs in with both Apps on GitHub's side. */
async function tryFactory(walk: Walk, project: Project) {
	const { client, branch, repository } = project;
	const { machine } = walk;
	const workflow = `/actions/workflows/${workflowPath.split("/").at(-1)}`;
	const latest = async () =>
		(
			await client.get(
				`${workflow}/runs?event=workflow_dispatch&per_page=1`,
				runsSchema,
			)
		).workflow_runs[0];
	const actions = `https://github.com/${repository}/actions`;
	const before = (await latest().catch(() => undefined))?.id ?? 0;
	for (let attempt = 1; ; attempt++) {
		try {
			await client.send(
				"POST",
				`${workflow}/dispatches`,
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
				return false;
			}
			await machine.wait(5_000);
		}
	}
	walk.say("Started. This takes a minute or two, and I wait for it.");
	for (let look = 0; look < 90; look++) {
		await machine.wait(10_000);
		const run = await latest();
		if (!run || run.id <= before || run.status !== "completed") continue;
		if (run.conclusion === "success") {
			walk.done("The factory started on GitHub and signed in with its Apps");
			return true;
		}
		walk.warn("The test did not pass. This page says why, in the red step:");
		walk.show(
			new RegExp(
				`^https://github\\.com/${repository}/actions/runs/\\d+$`,
				"i",
			).test(run.html_url)
				? run.html_url
				: actions,
		);
		walk.say(
			'If it names a permission that an App needs, open that App with "Edit" on the page below. Add the permission under "Permissions & events" and save. Then press "Install App", then the gear, and accept it. If it names a secret or an App, start this guide again and replace that one.',
		);
		walk.show(pages(project).apps);
		return false;
	}
	walk.warn("It has not ended after 15 minutes. You can follow it here:");
	walk.show(actions);
	return false;
}

/** A factory that is turned off ends its test at once, which shows nothing. */
async function isTurnedOff(walk: Walk, project: Project) {
	const found = await readVariable(project.client, masterSwitch).catch(
		(error) => {
			if (!isRefusal(error)) throw error;
			walk.warn(
				`I can't see whether the factory is turned off. If the variable ${masterSwitch} is there and is not true, the test passes without showing anything. Have a look at this page first:`,
			);
			walk.show(pages(project).variables);
		},
	);
	if (!found || found.value === "true") return false;
	walk.warn(
		`The factory is turned off, so I can't test it: the variable ${masterSwitch} is not true. Set it to true when the factory may work again, and start this guide once more:`,
	);
	walk.show(pages(project).variables);
	return true;
}

/** Says what the test starts, and runs it after a yes. */
async function askAboutTest(walk: Walk, project: Project, choices: Choices) {
	const { goesOn, untouched } = await ticketsAtStart(project, choices);
	walk.say(
		goesOn.length
			? `The test starts the factory once. It also goes on with these tickets, and that costs money: ${numbers(goesOn)}.`
			: `The test starts the factory once. ${
					untouched.length
						? `Nobody's approval counts for ${numbers(untouched)}, so no agent starts there.`
						: "No ticket is waiting."
				} It signs in with its Apps and runs no AI, so it costs nothing but a minute or two of GitHub Actions.`,
	);
	return (await walk.confirm("Should I start it?"))
		? tryFactory(walk, project)
		: undefined;
}

const stages = [
	"Choose how the factory works",
	"Prepare your repository on GitHub",
	"The engineering App, for the agents that write code",
	"The review App, for the agents that review code",
	"Your Claude key",
	"Put the factory into your project",
	"Try it",
] as const;

export async function setUp(walk: Walk, project: Project, factory: Factory) {
	const start = (index: number) =>
		walk.heading(
			`Step ${index + 1} of ${stages.length}: ${stages[index] ?? ""}`,
		);
	const { repository } = project;
	const choices = await openChoices(walk, project, factory.root);

	start(0);
	walk.say(
		choices.isResumed
			? "These are your choices from last time:"
			: "This is what I suggest for your project:",
	);
	await settleChoices(walk, project, choices, factory.root);

	start(1);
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
			"It waits for a factory that is not there yet, so it would block the setup. We turn it on again at the end.",
		);
	await prepareGitHub(walk, project, choices.config);

	start(2);
	walk.say(
		"The factory acts on GitHub through two Apps that belong to you: the engineering App and the review App. This step is about the engineering App. It opens the pull requests for the agents that write code, such as the General Engineer and the TypeScript Engineer, and looks after the tickets.",
	);
	await connectApp(walk, project, choices, "engineering");

	start(3);
	const reviews = choices.config.autonomyLevel >= 3;
	if (reviews) {
		walk.say(
			"This step is about the review App. It publishes the reviews of the agents that check the code, such as the Code Reviewer and the Security Engineer. It has to be a second App, because GitHub does not let the author of a pull request approve it.",
		);
		await connectApp(walk, project, choices, "review");
	} else
		walk.say(
			"You chose that the factory does not review, so it needs no review App.",
		);

	start(4);
	walk.say("The agents work with Claude, and need a key of yours for it.");
	await connectClaude(walk, project, choices);

	start(5);
	await askAboutTickets(walk, project, choices);
	await writeFiles(walk, project, choices, factory);

	start(6);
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
			`The rule "${rulesetName}" stays off for now, so you have nothing to do there yet. You turn it on when your first ticket has worked, because it holds back every pull request until the factory has reported on it.`,
		);
	const passed = (await isTurnedOff(walk, project))
		? undefined
		: await askAboutTest(walk, project, choices);

	walk.heading(
		passed === false ? "Almost there" : "Your software factory is set up",
	);
	if (passed === undefined)
		walk.warn(
			"The test did not run, so nobody knows yet whether the saved keys of the Apps work.",
		);
	walk.say(passed === false ? "After the test passes:" : "What comes next:");
	walk.steps([
		"Write a small first ticket with clear acceptance criteria. Give it the label ready-for-agent when it may start. From then on it costs money, up to your limits.",
		...(reviews && !isRuleActive
			? [
					`When that ticket worked, open the rule "${rulesetName}", set it to Active and press "Save changes". Then nobody can merge before the factory is done. The rule holds back pull requests by people too. As an admin you can let each one through with the label ${clearingLabel}.`,
				]
			: []),
	]);
	walk.show(
		[
			pages(project).issues,
			...(reviews && !isRuleActive ? [pages(project).rules] : []),
		].join("\n"),
	);
	walk.say(
		"Start this guide again whenever you want to check the setup, change it or remove the factory.",
	);
}
