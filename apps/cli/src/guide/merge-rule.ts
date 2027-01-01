import { parse } from "yaml";
import { z } from "zod";
import { GitHubError } from "../../../../adapters/github/src/http.js";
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
import { type Project, pages, readOnGitHub } from "./project.js";
import { ruleSteps } from "./settings.js";
import { lastStepChoice } from "./tickets.js";
import type { Walk } from "./walk.js";

/** How somebody's own pull request gets past the rule, once that is on. */
async function wayForPeople(project: Project, isPublic: boolean) {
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
	return isPublic && on.pull_request_target?.types?.includes("labeled")
		? "blocked"
		: "label";
}

/** Offers to turn the rule on, as a question of its own. */
export async function offerRule(
	walk: Walk,
	project: Project,
	config: ProjectConfig,
	{ isPublic, isFactory }: { isPublic: boolean; isFactory: boolean },
): Promise<string[]> {
	const { client, branch } = project;
	const plan = planProvisioning(config, await readResources(client));
	const rule = plan.resources.find(({ kind }) => kind === "ruleset");
	if (rule?.action === "unchanged") {
		walk.done(
			`The rule "${rulesetName}" is on, so nobody can merge before the factory is done`,
		);
		return [];
	}
	if (rule?.step !== turnRulesetOn) {
		walk.warn(
			`I can't turn on the rule "${rulesetName}" as it is. Go through the setup again, and I help you with that.`,
		);
		return [
			`The rule "${rulesetName}": ${rule?.step ?? "it is not there yet"}.`,
		];
	}
	const way = await wayForPeople(project, isPublic);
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
	const stays = `The rule "${rulesetName}" is off, so a pull request can be merged before the factory is done with it.`;
	if (isFactory && way !== "label") {
		walk.say(
			"This is the factory's own repository. The rule stays off here until people's pull requests have a way through.",
		);
		return [stays];
	}
	const later = `${stays} To turn it on, start this guide again and choose "${lastStepChoice}".`;
	if (!(await walk.confirm(`Should I turn the rule "${rulesetName}" on now?`)))
		return [later];
	try {
		await activateRuleset({ client, config, approval: plan.digest });
	} catch (error) {
		if (!(error instanceof GitHubError)) throw error;
		walk.warn(`GitHub did not turn it on: ${error.message}.`);
		walk.say("You can do it yourself on this page:");
		walk.show(pages(project).rules);
		walk.steps(ruleSteps("Active"));
		return [later];
	}
	walk.done(
		`The rule "${rulesetName}" is on. You can turn it off again at any time: ${pages(project).rules}`,
	);
	return [];
}
