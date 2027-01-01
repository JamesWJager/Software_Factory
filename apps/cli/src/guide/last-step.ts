import { z } from "zod";
import { authorizingLabel } from "../../../../adapters/github/src/issues.js";
import {
	type ProjectConfig,
	parseProjectConfig,
} from "../../../../packages/config/src/index.js";
import { mergeCheck } from "../../../../packages/contracts/src/index.js";
import { readCompatibility } from "../../../../packages/distribution/src/index.js";
import { configPath } from "../../../../packages/installation/src/index.js";
import type { TicketState } from "../../../../packages/lifecycle/src/index.js";
import { startTicket } from "./first-ticket.js";
import { follow } from "./follow.js";
import { offerRule } from "./merge-rule.js";
import { type Project, readOnGitHub } from "./project.js";
import { isRuleOn } from "./settings.js";
import {
	issueSchema,
	lastStepChoice,
	numbers,
	pullsFor,
	ticketsAtStart,
} from "./tickets.js";
import type { Walk } from "./walk.js";

/**
 * Whether the merge rule would have let a ticket's change in: the review App that
 * the rule waits for reported on it, and it was merged. Without a review App
 * there is no such rule.
 */
async function hasPassed(
	project: Project,
	ticket: number,
	reviewApp: number | undefined,
) {
	if (reviewApp === undefined) return true;
	for (const { merged_at, head } of await pullsFor(project, ticket)) {
		if (!merged_at) continue;
		const { check_runs: runs } = await project.client.get(
			`/commits/${head.sha}/check-runs?check_name=${encodeURIComponent(mergeCheck)}`,
			z.object({
				check_runs: z.array(
					z.object({
						conclusion: z.string().nullable(),
						app: z.object({ id: z.number() }).nullish(),
					}),
				),
			}),
		);
		if (
			runs.some(
				({ conclusion, app }) =>
					conclusion === "success" && app?.id === reviewApp,
			)
		)
			return true;
	}
	return false;
}

/** A ticket that went all the way, read from GitHub and not remembered. */
async function findWorked(project: Project, reviewApp: number | undefined) {
	const state: TicketState = "completed";
	const closed = await project.client.get(
		`/issues?state=closed&labels=${state}&per_page=20`,
		z.array(issueSchema),
	);
	for (const { number, state_reason, pull_request } of closed)
		if (
			!pull_request &&
			state_reason === "completed" &&
			(await hasPassed(project, number, reviewApp))
		)
			return number;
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
	if (config.securityProfile === "enterprise" && config.autonomyLevel <= 3)
		return true;
	walk.warn(
		"Before a ticket can start here, every change has to need your approval. Go through the setup again. In step 1, type the number of Security and answer enterprise, and keep level 3.",
	);
	return false;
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
	const config = parseProjectConfig(await readOnGitHub(project, configPath));
	if (config.autonomyLevel < 2) {
		walk.say(
			"You chose that the factory only plans, so it works on no ticket.",
		);
		return [];
	}
	const { repository: factory } = readCompatibility(factoryRoot);
	const isFactory = factory.toLowerCase() === project.repository.toLowerCase();
	const { private: isPrivate } = await project.client.get(
		"",
		z.object({ private: z.boolean() }),
	);
	const reviewApp =
		config.autonomyLevel >= 3 ? config.identities.review?.appId : undefined;

	let worked = await findWorked(project, reviewApp);
	if (worked === undefined) {
		const again = `start this guide again and choose "${lastStepChoice}"`;
		const offer =
			reviewApp === undefined || (await isRuleOn(project))
				? ""
				: " I also offer you the merge rule then.";
		if (isFactory && !checkOwnLimits(walk, factory, config))
			return [`Set the profile enterprise. After that, ${again}.`];
		const { goesOn } = await ticketsAtStart(project, config);
		// One that waits for an answer goes on too, once somebody gives it.
		const asking = await project.client.get(
			`/issues?state=open&labels=${"needs-info" satisfies TicketState}`,
			z.array(issueSchema),
		);
		const begun = [...goesOn, ...asking.map(({ number }) => number)];
		const [underway] = begun;
		let ticket: number | undefined;
		if (underway === undefined) {
			walk.say(
				"A first small ticket shows whether everything works. You see every word of it before it starts.",
			);
			ticket = await startTicket(walk, project, config, !isPrivate);
			if (ticket === undefined)
				return [
					`Start with one small ticket. When you are ready, ${again}. Or write it on GitHub and give it the label ${authorizingLabel}. From then on it costs money, up to your limits.${offer}`,
				];
		} else {
			walk.say(`Already approved or under way: ${numbers(begun)}.`);
			if (await walk.confirm(`Should I follow #${underway} until it is done?`))
				ticket = underway;
		}
		if (ticket !== undefined && (await follow(walk, project, ticket))) {
			if (await hasPassed(project, ticket, reviewApp)) worked = ticket;
			else
				walk.warn(
					`I found no merged pull request for it on which your review App reported "${mergeCheck}". The rule waits for that, so I don't offer it yet.`,
				);
		}
		if (worked === undefined)
			return [`When ticket #${ticket ?? underway} is done, ${again}.${offer}`];
	} else walk.done(`Ticket #${worked} went all the way, so the factory works`);

	return reviewApp === undefined
		? []
		: offerRule(walk, project, config, { isPublic: !isPrivate, isFactory });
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
