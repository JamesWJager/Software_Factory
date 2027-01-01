import { z } from "zod";
import { authorizingLabel } from "../../../../adapters/github/src/issues.js";
import { readResources } from "../../../../adapters/github/src/provisioning.js";
import { ticketOfBranch } from "../../../../adapters/github/src/pulls.js";
import {
	type ProjectConfig,
	parseProjectConfig,
} from "../../../../packages/config/src/index.js";
import { mergeCheck } from "../../../../packages/contracts/src/index.js";
import {
	readCompatibility,
	workflowPath,
} from "../../../../packages/distribution/src/index.js";
import { configPath } from "../../../../packages/installation/src/index.js";
import { masterSwitch } from "../../../../packages/switches/src/index.js";
import { chooseTicket } from "./first-ticket.js";
import { follow } from "./follow.js";
import { offerRule, wayForPeople } from "./merge-rule.js";
import {
	fetchBranch,
	isPublic,
	type Project,
	pages,
	readOnGitHub,
} from "./project.js";
import {
	isFactoryOff,
	isMissing,
	issueSchema,
	lastStepChoice,
	numbers,
	ticketsAtStart,
} from "./tickets.js";
import type { Walk } from "./walk.js";

/** Whether an App reported on a commit that it may be merged. */
async function hasReported(
	{ client }: Project,
	commit: string,
	reviewApp: number,
) {
	const { check_runs: runs } = await client.get(
		`/commits/${commit}/check-runs?check_name=${encodeURIComponent(mergeCheck)}`,
		z.object({
			check_runs: z.array(
				z.object({
					conclusion: z.string().nullable(),
					app: z.object({ id: z.number() }).nullish(),
				}),
			),
		}),
	);
	return runs.some(
		({ conclusion, app }) => conclusion === "success" && app?.id === reviewApp,
	);
}

/**
 * A ticket that went all the way, read from GitHub and not remembered: its pull
 * request is merged, and the factory or a person closed it as completed. The
 * merge rule waits for the review App, so with one, that App has to have reported
 * on the pull request too.
 */
async function findWorked(project: Project, reviewApp: number | undefined) {
	// An older ticket is not found. A new one then shows the same.
	const closed = await project.client.get(
		"/pulls?state=closed&sort=updated&direction=desc&per_page=100",
		z.array(
			z.object({
				merged_at: z.string().nullable(),
				head: z.object({
					ref: z.string(),
					sha: z.string(),
					repo: z.object({ full_name: z.string() }).nullish(),
				}),
			}),
		),
	);
	for (const { merged_at, head } of closed) {
		const ticket = ticketOfBranch(head.ref);
		if (!merged_at || ticket === undefined) continue;
		if (head.repo?.full_name !== project.repository) continue;
		if (reviewApp && !(await hasReported(project, head.sha, reviewApp)))
			continue;
		const found = await project.client
			.get(`/issues/${ticket}`, issueSchema)
			.catch((error: unknown) => {
				if (!isMissing(error)) throw error;
				return undefined;
			});
		if (found?.state_reason === "completed") return ticket;
	}
	return undefined;
}

/**
 * The factory's own repository has limits until a release can judge the next one
 * (docs/adr/0013-trusted-predecessor.md). Returns whether a ticket may start.
 */
function checkOwnLimits(walk: Walk, factory: string, config: ProjectConfig) {
	walk.say(
		"This is the factory's own repository. Give it small tickets only, and none about what the factory may start, publish or merge. These are its limits:",
	);
	walk.show(
		`https://github.com/${factory}/blob/main/docs/installation.md#set-the-factory-up-on-its-own-repository`,
	);
	if (config.securityProfile === "enterprise") return true;
	walk.warn(
		"Before a ticket can start here, every change has to need your approval.",
	);
	return false;
}

/** What GitHub has now, because an answer or a ticket can take hours. */
async function readConfig(project: Project) {
	await fetchBranch(project);
	return parseProjectConfig(await readOnGitHub(project, configPath));
}
const reviewAppOf = ({ autonomyLevel, identities }: ProjectConfig) =>
	autonomyLevel >= 3 ? identities.review?.appId : undefined;
const again = `start this guide again and choose "${lastStepChoice}"`;

/**
 * What keeps the whole factory from working, with what to do about it. Then no
 * ticket moves, and the merge rule would hold back every pull request.
 */
async function findStandstill(walk: Walk, project: Project) {
	const effect =
		"No ticket starts until it is on again, and the merge rule would hold back every pull request.";
	const { variables, actions } = pages(project);
	if (await isFactoryOff(project)) {
		walk.say(`The factory is turned off. ${effect}`);
		return `Set the variable ${masterSwitch} to true when the factory may work again: ${variables}. Then ${again}.`;
	}
	const { workflows } = await readResources(project.client);
	const own = workflows.find(({ path }) => path === workflowPath);
	if (!own || own.state === "active") return undefined;
	walk.say(`The workflow of the factory is turned off. ${effect}`);
	return `Open the workflow "Software Factory" here and turn it on: ${actions}. Then ${again}.`;
}

/** Leads to a ticket that worked. Returns what is left when none has yet. */
async function tryTicket(
	walk: Walk,
	project: Project,
	config: ProjectConfig,
	isFactory: boolean,
): Promise<string[]> {
	const reviewApp = reviewAppOf(config);
	const { ruleset } = await readResources(project.client);
	const canOffer =
		reviewApp &&
		typeof ruleset === "object" &&
		!ruleset.isActive &&
		(!isFactory || (await wayForPeople(project)) === "label");
	const offer = canOffer ? ["After that, I offer you the merge rule."] : [];
	const { goesOn, asking } = await ticketsAtStart(project, config);
	const begun = [...goesOn, ...asking];
	walk.say(
		begun.length
			? `These tickets are approved or under way already: ${numbers(begun)}.`
			: "A first small ticket shows whether everything works. You see every word of it before it starts.",
	);
	const ticket = await chooseTicket(
		{ walk, project, config, isPublic: await isPublic(project) },
		begun,
	);
	if (ticket === undefined)
		return [
			begun.length
				? `When one of the tickets ${numbers(begun)} is done, ${again}.`
				: `Start with one small ticket. When you are ready, ${again}. Or write it on GitHub and give it the label ${authorizingLabel}. From then on it costs money, up to your limits.`,
			...offer,
		];
	const isDone = await follow(walk, project, ticket, reviewApp !== undefined);
	if (!isDone) return [`When ticket #${ticket} is done, ${again}.`, ...offer];
	if ((await findWorked(project, reviewApp)) !== undefined) return [];
	walk.warn(
		reviewApp
			? `I found no merged pull request of the factory on which your review App reported "${mergeCheck}". The rule waits for that, so I don't offer it yet.`
			: "I found no merged pull request of the factory for it, so it does not show yet that everything works.",
	);
	return [`Try another small ticket. For that, ${again}.`, ...offer];
}

/**
 * Leads from a finished setup to a first ticket that worked, and then to the
 * merge rule. Each is a question of its own: one spends money, and the other
 * decides who can merge. Returns what is left for the person.
 */
export async function takeLastStep(
	walk: Walk,
	project: Project,
	factoryRoot: string,
): Promise<string[]> {
	const config = await readConfig(project);
	if (config.autonomyLevel < 2) {
		walk.say(
			"You chose that the factory only plans, so it works on no ticket.",
		);
		return [
			"If it should work on tickets, go through the setup again and choose level 2 or 3 in step 1.",
		];
	}
	const standstill = await findStandstill(walk, project);
	if (standstill) return [standstill];
	const { repository: factory } = readCompatibility(factoryRoot);
	const isFactory = factory.toLowerCase() === project.repository.toLowerCase();

	const worked = await findWorked(project, reviewAppOf(config));
	if (worked === undefined) {
		if (isFactory && !checkOwnLimits(walk, factory, config))
			return [
				"Go through the setup again. In step 1, type the number of Security, answer enterprise, and keep level 3.",
			];
		const left = await tryTicket(walk, project, config, isFactory);
		if (left.length) return left;
	} else walk.done(`Ticket #${worked} went all the way, so the factory works`);

	// Following a ticket can take hours.
	const latest = await readConfig(project);
	if (reviewAppOf(latest) === undefined) return [];
	const meanwhile = await findStandstill(walk, project);
	return meanwhile ? [meanwhile] : offerRule(walk, project, latest, isFactory);
}

export function showWhatIsLeft(walk: Walk, left: string[]) {
	if (left.length) {
		walk.say("What comes next:");
		walk.steps(left);
	} else
		walk.say(
			`Nothing is left to do. From now on, give a ticket the label ${authorizingLabel} when the factory may start on it.`,
		);
}
