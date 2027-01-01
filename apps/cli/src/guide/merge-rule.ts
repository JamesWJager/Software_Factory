import { parse } from "yaml";
import { z } from "zod";
import {
	activateRuleset,
	readResources,
} from "../../../../adapters/github/src/provisioning.js";
import type { ProjectConfig } from "../../../../packages/config/src/index.js";
import { clearingLabel } from "../../../../packages/contracts/src/index.js";
import { workflowPath } from "../../../../packages/distribution/src/index.js";
import {
	planProvisioning,
	rulesetName,
	turnRulesetOn,
} from "../../../../packages/installation/src/index.js";
import { isPublic, type Project, pages, readOnGitHub } from "./project.js";
import { isRuleOn, ruleSteps } from "./settings.js";
import { lastStepChoice, whenAway } from "./tickets.js";
import type { Walk } from "./walk.js";

/** How somebody's own pull request gets past the rule, once that is on. */
async function wayForPeople(project: Project, isSeenByAll: boolean) {
	const workflow = await readOnGitHub(project, workflowPath);
	if (!workflow.includes(clearingLabel)) return "none";
	const { on } = z
		.object({
			on: z.object({
				pull_request_target: z
					.object({ types: z.array(z.string()) })
					.partial()
					.nullish(),
			}),
		})
		.parse(parse(workflow));
	// GitHub blocks this event in public repositories, unless a policy allows it.
	return isSeenByAll && on.pull_request_target?.types?.includes("labeled")
		? "blocked"
		: "label";
}

const isOff = `The rule "${rulesetName}" is off, so a pull request can be merged before the factory is done with it.`;
const comeBack = `To turn it on, start this guide again and choose "${lastStepChoice}".`;

/** Says what the rule does here, above all to the person's own pull requests. */
function explainRule(
	walk: Walk,
	{ branch }: Project,
	way: Awaited<ReturnType<typeof wayForPeople>>,
) {
	walk.say(
		`The last part is the rule "${rulesetName}". Once it is on, nobody can merge into ${branch} before the factory has reported on the pull request. That holds back pull requests by people too, yours included.`,
	);
	if (way === "label")
		walk.say(
			`As an admin, you let each of those through with the label ${clearingLabel}.`,
		);
	if (way === "blocked")
		walk.warn(
			`Your own pull requests would most likely be stuck. The label ${clearingLabel} should let them through, but it needs the event pull_request_target, and GitHub blocks that in public repositories unless you allowed it. You would have to turn the rule off for each of them.`,
		);
	if (way === "none")
		walk.warn(
			"Your own pull requests would be stuck, because the version of the factory in your project has no way to let them through. Go through the setup again first, to get a newer version.",
		);
}

/** Says what GitHub has now, after an attempt that did not end as it should. */
async function checkAfterFailure(walk: Walk, project: Project, error: Error) {
	const { rules } = pages(project);
	walk.warn(`That did not go as planned. ${error.message}.`);
	const isOn = await isRuleOn(project).catch(whenAway);
	if (isOn === false) {
		walk.say("The rule is still off. You can turn it on yourself:");
		walk.show(rules);
		walk.steps(ruleSteps("Active"));
		return [`${isOff} ${comeBack}`];
	}
	walk.say(
		isOn
			? `The rule "${rulesetName}" is on now. Please look at it once:`
			: `I can't see whether the rule "${rulesetName}" is on now. Please look:`,
	);
	walk.show(rules);
	return [`Look at the rule "${rulesetName}": ${rules}`];
}

/** Offers to turn the rule on, as a question of its own. */
export async function offerRule(
	walk: Walk,
	project: Project,
	config: ProjectConfig,
	isFactory: boolean,
): Promise<string[]> {
	const { client } = project;
	const read = async () =>
		planProvisioning(config, await readResources(client));
	for (;;) {
		const plan = await read();
		const rule = plan.resources.find(({ kind }) => kind === "ruleset");
		if (rule?.action === "unchanged") {
			walk.done(
				`The rule "${rulesetName}" is on, so nobody can merge before the factory is done`,
			);
			return [];
		}
		if (rule?.step !== turnRulesetOn) {
			walk.warn(`I can't turn on the rule "${rulesetName}" as it is now.`);
			return [
				rule?.step
					? `The rule "${rulesetName}": ${rule.step}.`
					: `The rule "${rulesetName}" is missing. Go through the setup again, and I make a new one.`,
			];
		}
		const way = await wayForPeople(project, await isPublic(project));
		explainRule(walk, project, way);
		if (isFactory && way !== "label") {
			walk.say(
				"This is the factory's own repository, so I leave the rule off until the label works here.",
			);
			return [isOff];
		}
		if (!(await walk.decide(`Should I turn the rule "${rulesetName}" on now?`)))
			return [`${isOff} ${comeBack}`];
		// The question may have waited for hours.
		if ((await read()).digest !== plan.digest) {
			walk.warn("Something on GitHub changed meanwhile, so I look again.");
			continue;
		}
		try {
			await activateRuleset({ client, config, approval: plan.digest });
		} catch (error) {
			if (!(error instanceof Error)) throw error;
			return checkAfterFailure(walk, project, error);
		}
		walk.done(
			`The rule "${rulesetName}" is on. You can turn it off again at any time: ${pages(project).rules}`,
		);
		return [];
	}
}
