import {
	provision,
	readResources,
} from "../../../../adapters/github/src/provisioning.js";
import type { ProjectConfig } from "../../../../packages/config/src/index.js";
import {
	clearingLabel,
	mergeCheck,
} from "../../../../packages/contracts/src/index.js";
import { workflowPath } from "../../../../packages/distribution/src/index.js";
import {
	changesOf,
	type NewResource,
	planProvisioning,
	renderProvisioning,
	rulesetName,
	turnRulesetOn,
} from "../../../../packages/installation/src/index.js";
import type { Secret } from "../../../../packages/secrets/src/index.js";
import {
	isOnGitHub,
	type Project,
	pages,
	reasonOf,
	tryLater,
} from "./project.js";
import { whatIsOff } from "./tickets.js";
import type { Walk } from "./walk.js";

async function ruleStatus({ client }: Project) {
	const { ruleset } = await readResources(client);
	if (typeof ruleset === "string") return "missing";
	return ruleset.isActive ? "on" : "off";
}
export const isRuleOn = async (project: Project) =>
	(await ruleStatus(project)) === "on";

export const ruleSteps = (status: "Active" | "Disabled") => [
	`Open "${rulesetName}" in the list on the page.`,
	`Set "Enforcement status" to ${status}.`,
	'Scroll down and press "Save changes". Without that, nothing changes.',
];

/** GitHub blocks a branch that waits for a factory that is not there. */
export async function turnRuleOff(walk: Walk, project: Project, why: string) {
	await walk.untilFixed(async () =>
		(await isRuleOn(project))
			? {
					text: why,
					steps: ruleSteps("Disabled"),
					page: pages(project).rules,
				}
			: undefined,
	);
}

/**
 * Why the rule goes off and on again, for somebody to whom that looks like going
 * in a circle.
 */
export const rulePause = [
	`You turn the rule off on GitHub.`,
	"I send the files to GitHub. That takes a few seconds.",
	"You turn the rule on again, and I check that it is on.",
];

/** Names one of these parts, where it happens. */
export const partOf = (number: number) =>
	`Part ${number} of ${rulePause.length}: `;

/** Whether the person turned the rule off for the factory's files. */
export type Pause = { isOn: boolean };
/** Goes through something with such a pause, and never leaves it in silence. */
export async function withPause<T>(
	walk: Walk,
	project: Project,
	work: (pause: Pause) => Promise<T>,
) {
	const pause: Pause = { isOn: false };
	try {
		return await work(pause);
	} catch (error) {
		if (pause.isOn) await remindOfRule(walk, project);
		throw error;
	}
}
async function remindOfRule(walk: Walk, project: Project) {
	// Without an answer from GitHub, it says too much rather than too little.
	const status = await ruleStatus(project).catch(() => "off");
	if (status !== "off") return;
	walk.warn(
		`The rule "${rulesetName}" is still off, because you turned it off for the factory's files. Start this guide again to go on with them. Until the rule is on again, people can merge before the factory has checked anything. This is how you turn it on:`,
	);
	walk.explain({ steps: ruleSteps("Active"), page: pages(project).rules });
}

/** For a rule that was off only for a moment. A removal leaves it off. */
export async function turnRuleBackOn(
	walk: Walk,
	project: Project,
	/** Such as the part of a longer way that this is. */
	what = "",
) {
	if (!(await isOnGitHub(project))) return;
	await walk.untilFixed(async () =>
		(await ruleStatus(project)) === "off"
			? {
					text: `${what}Turn the rule "${rulesetName}" on again. It was off only for the factory's files. While it is on, nobody merges before the factory is done.`,
					steps: ruleSteps("Active"),
					page: pages(project).rules,
				}
			: undefined,
	);
	if (await isRuleOn(project))
		walk.done(`The rule "${rulesetName}" is on again`);
}

/**
 * Whether the factory in use lets an admin clear a pull request with a label. One
 * from before that is still at work until its update is merged.
 */
export async function takesLabel({ git, branch }: Project) {
	const { stdout } = await git.run("show", `origin/${branch}:${workflowPath}`);
	return stdout.includes(clearingLabel);
}

/** Why the label does not let a pull request in now, or nothing if it does. */
export async function whyNoLabel(project: Project) {
	if (!(await takesLabel(project)))
		return "Your version of the factory does not know the label yet that lets one in. After this update, a label will be enough.";
	const off = await whatIsOff(project);
	return (
		off &&
		`The ${off === "workflow" ? "workflow of the " : ""}factory is turned off, so it does not notice the label that lets one in.`
	);
}

/** How the rule treats a pull request of this project that a person opens. */
export async function ruleForPeople(project: Project) {
	if (!(await isRuleOn(project))) return "off";
	return (await whyNoLabel(project)) ? "blocks" : "takes-label";
}

/** How somebody gets past the rule with the label, on the pull request's page. */
export const labelSteps = ({ isPublic }: Project) => [
	`Open "Labels" on the right and choose ${clearingLabel}.`,
	...(isPublic
		? [
				"Write any comment on the pull request. In a public repository GitHub does not tell the factory about the label, so it would look only once an hour.",
			]
		: []),
	`Wait a minute or two, until the check "${mergeCheck}" has passed.`,
	"Merge the pull request.",
];

/** Shows that for a pull request that is there, which leaves the rule on. */
export function explainLabel(walk: Walk, project: Project) {
	walk.say(
		`The rule "${rulesetName}" holds back pull requests that the factory did not review, and this is one. As an admin you can let it through:`,
	);
	walk.explain({
		place: "on the page of the pull request",
		steps: labelSteps(project),
	});
}

/** What somebody does to merge a pull request that the rule holds back. */
export async function whatHoldsBack(walk: Walk, project: Project) {
	walk.warn(
		`The rule "${rulesetName}" is on, so GitHub does not let you merge this one. ${(await whyNoLabel(project)) ?? ""}`,
	);
	return {
		steps: [
			...ruleSteps("Disabled"),
			"Merge the pull request. I remind you to turn the rule on again.",
		],
		page: pages(project).rules,
	};
}

/** How people read the kinds that are listed one by one. */
const kinds: Record<Exclude<NewResource["kind"], "label">, string> = {
	environment: "Environment",
	ruleset: "Rule",
	variable: "Switch",
};
const namesOf = (resources: { name: string }[]) =>
	resources.map(({ name }) => name).join(", ");

function explainMissingSwitches(walk: Walk, project: Project) {
	walk.say(
		"The factory also works without them. When you need one, you can add it yourself on this page:",
	);
	walk.show(pages(project).variables);
}

/**
 * Creates the labels, environments, switches and rule that are missing, and colors labels
 * for which nobody chose a color, after a yes to exactly these. It changes
 * nothing else that exists.
 */
export async function prepareGitHub(
	walk: Walk,
	project: Project,
	config: ProjectConfig,
) {
	const { client, repository } = project;
	for (;;) {
		const plan = planProvisioning(config, await readResources(client));
		const changes = changesOf(plan);
		const missing = changes.filter(({ action }) => action === "create");
		const colorless = changes.filter(({ action }) => action === "update");
		const badPlace = plan.resources.find(
			({ kind, action }) => kind === "environment" && action === "manual",
		);
		if (badPlace) {
			walk.warn(`Environment ${badPlace.name}: ${badPlace.step}.`);
			walk.say(
				"I can't go on without a safe place for the keys. On a private repository, environments need a paid plan of GitHub.",
			);
			await walk.handOver({
				steps: [
					"Open the environment that is named above, and do what the yellow line says. If the page offers no environments, your GitHub plan does not include them for this repository.",
				],
				page: pages(project).environments,
			});
			continue;
		}
		const rule = plan.resources.find(({ kind }) => kind === "ruleset");
		if (config.identities.review && rule?.action === "manual") {
			const { ruleset } = await readResources(client);
			if (typeof ruleset === "object" && rule.step !== turnRulesetOn) {
				walk.warn(
					`The rule "${rulesetName}" does not fit your choices. Either change it, or delete it on that page, and I make a new one.`,
				);
				await walk.handOver({
					steps: [`${rule.step}.`],
					page: pages(project).rules,
				});
				continue;
			}
			if (ruleset === "not-offered") walk.warn(`${rule.step}.`);
		}
		const hidden = plan.resources.find(
			({ kind, action }) => kind === "variable" && action === "manual",
		);
		if (hidden) {
			walk.warn(
				"GitHub does not show me whether your project has the switches that stop the factory. Your sign-in needs write access to Variables for that.",
			);
			explainMissingSwitches(walk, project);
		}
		if (!changes.length) {
			walk.done(`${repository} has every setting the factory needs`);
			return;
		}
		const labels = missing.filter(
			({ kind, name }) => kind === "label" && name !== clearingLabel,
		);
		if (missing.length) {
			walk.say("This is missing on GitHub, and I can create it:");
			walk.list([
				...(labels.length
					? [
							`${labels.length} labels that show where a ticket stands: ${namesOf(labels)}`,
						]
					: []),
				...(missing.some(({ name }) => name === clearingLabel)
					? [
							`Label ${clearingLabel}: with it, an admin lets a pull request in without a factory review`,
						]
					: []),
				...missing.flatMap(({ kind, name, description }) =>
					kind === "label" ? [] : [`${kinds[kind]} ${name}: ${description}`],
				),
			]);
		}
		if (colorless.length) {
			walk.say(
				"Nobody chose a color for these labels yet. I can give them the factory's colors, so you see at a glance which tickets wait for you:",
			);
			walk.list([namesOf(colorless)]);
		}
		walk.say(
			colorless.length
				? "Nothing else that exists is changed."
				: "Nothing that exists is changed.",
		);
		const [question, yes] = !colorless.length
			? ["Should I create this on GitHub?", "create it"]
			: missing.length
				? ["Should I create and color this on GitHub?", "create and color it"]
				: ["Should I color them on GitHub?", "color them"];
		if (
			!(await walk.approve(question, {
				yes,
				no: "change nothing on GitHub, and stop the guide here",
				details: () => renderProvisioning(plan),
			}))
		)
			walk.stop("Nothing was changed on GitHub.");
		const { refused } = await provision({
			client,
			config,
			approval: plan.digest,
		});
		if (!refused.length) {
			walk.done("Done, and checked on GitHub");
			return;
		}
		const switches = refused.filter(({ kind }) => kind === "variable");
		const others = refused.filter(({ kind }) => kind !== "variable");
		for (const { kind, name, reason } of others)
			walk.warn(`GitHub refused ${kind} ${name}: ${reason}`);
		if (switches[0]) {
			walk.warn(
				`GitHub refused the switches ${namesOf(switches)}: ${switches[0].reason}`,
			);
			explainMissingSwitches(walk, project);
		}
		if (!others.length) return;
		if (others.every(({ kind }) => kind === "ruleset")) {
			walk.say(
				`Without the rule, GitHub lets people merge before the factory is done. Merge only when the check "Factory / merge-eligibility" has passed. GitHub offers such rules for public repositories and with its paid plans.`,
			);
			return;
		}
		walk.say(
			"On a private repository, environments need a paid plan of GitHub. Without them any branch could read your keys, so I can't go on.",
		);
		await walk.pause(
			"Should I try again? Otherwise stop with Ctrl+C.",
			"Try again",
		);
	}
}

/** Whether GitHub holds a secret. Nobody can read its value, not even you. */
export async function hasSecret(
	project: Project,
	environment: string,
	name: string,
) {
	const { environments } = await readResources(project.client);
	return Boolean(
		environments
			?.find((found) => found.name.toLowerCase() === environment)
			?.secrets?.includes(name),
	);
}

/** Hands a secret to the GitHub CLI, which encrypts it before it is sent. */
export async function saveSecret(
	walk: Walk,
	project: Project,
	{
		environment,
		name,
		value,
	}: { environment: string; name: string; value: Secret },
) {
	await walk.untilFixed(async () => {
		const saved = await walk.machine.run(
			"gh",
			[
				"secret",
				"set",
				name,
				"--env",
				environment,
				"--repo",
				`github.com/${project.repository}`,
			],
			{ input: value.reveal() },
		);
		if (saved.code !== 0)
			return {
				text: `GitHub did not take ${name}. It said: ${reasonOf(saved, [value])}`,
				steps: [tryLater],
				place: "before I try again",
			};
		return (await hasSecret(project, environment, name))
			? undefined
			: {
					text: `GitHub does not show ${name} in ${environment} yet.`,
					steps: [tryLater],
					place: "before I try again",
				};
	});
	walk.done(`Saved on GitHub as ${name}, in the environment ${environment}`);
}
