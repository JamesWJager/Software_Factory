import { z } from "zod";
import { credentialKind } from "../../../../adapters/claude-code/src/credential.js";
import { GitHubError } from "../../../../adapters/github/src/http.js";
import { readResources } from "../../../../adapters/github/src/provisioning.js";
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

const active: TicketState[] = [
	"needs-triage",
	"ready-for-agent",
	"blocked",
	"in-progress",
	"in-review",
	"needs-rework",
	"needs-approval",
	"ready-to-merge",
	"verifying",
];
/** Open tickets the factory may work on as soon as it is there. */
async function waitingTickets({ client }: Project) {
	const issue = z.object({
		number: z.number(),
		labels: z.array(z.object({ name: z.string() })),
	});
	const lists = await Promise.all(
		active.map(async (state) =>
			(await client.list(`/issues?state=open&labels=${state}`, issue)).filter(
				({ labels }) => labels.some(({ name }) => name === state),
			),
		),
	);
	return [...new Set(lists.flat().map(({ number }) => number))].sort(
		(a, b) => a - b,
	);
}

/** Work that costs money must not start because somebody forgot a label. */
async function askAboutTickets(walk: Walk, project: Project) {
	const waiting = await waitingTickets(project);
	if (!waiting.length) return;
	walk.warn(
		`These open tickets already have a label of the factory: ${waiting.map((number) => `#${number}`).join(", ")}. Once its files are on ${project.branch}, it can go on with them by itself, and that costs money.`,
	);
	walk.say(
		`If you don't want that, take the labels off or close the tickets first: ${pages(project).issues}`,
	);
	if (!(await walk.confirm("May the factory work on them?")))
		await walk.pause(
			"Take the labels off now, and press Enter when that is done.",
		);
	else return;
	await askAboutTickets(walk, project);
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
			"If it names a secret or an App, start this guide again and replace that one.",
		);
		return false;
	}
	walk.warn("It has not ended after 15 minutes. You can follow it here:");
	walk.show(actions);
	return false;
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
	await askAboutTickets(walk, project);
	await writeFiles(walk, project, choices, factory);

	start(6);
	if (reviews) await prepareGitHub(walk, project, choices.config);
	const waiting = await waitingTickets(project);
	walk.say(
		waiting.length
			? `The test starts the factory once. It then also goes on with the waiting tickets, which costs money.`
			: "The test starts the factory once. No ticket is waiting, so it only signs in with its Apps. No AI runs, and it costs nothing but a minute or two of GitHub Actions.",
	);
	const passed = (await walk.confirm("Should I start it?"))
		? await tryFactory(walk, project)
		: undefined;

	walk.heading(
		passed === false ? "Almost there" : "Your software factory is set up",
	);
	if (passed === undefined)
		walk.warn(
			"You skipped the test, so nobody knows yet whether the saved keys of the Apps work.",
		);
	walk.say(passed === false ? "After the test passes:" : "What comes next:");
	walk.steps([
		"Write a small first ticket with clear acceptance criteria. Give it the label ready-for-agent when it may start. From then on it costs money, up to your limits.",
		...(reviews
			? [
					`When that ticket worked, open the rule "${rulesetName}", set it to Active and press "Save changes". Then nobody can merge before the factory is done. The rule holds back pull requests by people too.`,
				]
			: []),
	]);
	walk.show(
		[pages(project).issues, ...(reviews ? [pages(project).rules] : [])].join(
			"\n",
		),
	);
	walk.say(
		"Start this guide again whenever you want to check the setup, change it or remove the factory.",
	);
}
