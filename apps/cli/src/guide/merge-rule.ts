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
import {
	type Factory,
	isOwnProject,
	type Project,
	pages,
	readOnGitHub,
} from "./project.js";
import { isRuleOn, ruleSteps, takesLabel } from "./settings.js";
import { lastStepChoice, whenAway } from "./tickets.js";
import type { Walk } from "./walk.js";

/**
 * How somebody's own pull request gets past the rule, once that is on. In a public
 * repository GitHub does not report the label, and versions of the factory from
 * before that do not notice it. Only the version of this guide is sure to.
 */
export async function wayForPeople(project: Project, { revision }: Factory) {
	if (!(await takesLabel(project))) return "none";
	if (!project.isPublic) return "label";
	const workflow = await readOnGitHub(project, workflowPath);
	return workflow.includes(revision) ? "label" : "unsure";
}

const isOff = `The rule "${rulesetName}" is off, so a pull request can be merged before the factory is done with it.`;
const comeBack = `To turn it on, start this guide again and choose "${lastStepChoice}".`;

/** Says what the rule does here, above all to the person's own pull requests. */
function explainRule(
	walk: Walk,
	{ branch, isPublic }: Project,
	way: Awaited<ReturnType<typeof wayForPeople>>,
) {
	walk.say(
		`The last part is the rule "${rulesetName}". Once it is on, nobody can merge into ${branch} before the factory has reported on the pull request. That holds back pull requests by people too, yours included.`,
	);
	if (way === "label")
		walk.say(
			`As an admin, you let each of those through with the label ${clearingLabel}.${
				isPublic
					? " Your repository is public, so also write any comment on the pull request, or the factory notices only within the hour. The label can't help pull requests from forks. For one of those, you turn the rule off for a moment."
					: ""
			}`,
		);
	else
		walk.warn(
			way === "none"
				? "Your own pull requests would be stuck, because the version of the factory in your project has no way to let them through. Go through the setup again first, to get a newer version."
				: `Your own pull requests could be stuck. The label ${clearingLabel} should let them through, but in a public repository that needs a recent version of the factory, and your project has another one than this guide. Go through the setup again first, to get the same.`,
		);
}

/** Says what GitHub has now, after an attempt that did not end as it should. */
async function checkAfterFailure(walk: Walk, project: Project, error: Error) {
	const { rules } = pages(project);
	walk.warn(`That did not go as planned. ${error.message}.`);
	const isOn = await isRuleOn(project).catch(whenAway);
	if (isOn === false) {
		walk.say("The rule is still off. You can turn it on yourself:");
		walk.explain({ steps: ruleSteps("Active"), page: rules });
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
	factory: Factory,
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
		const way = await wayForPeople(project, factory);
		explainRule(walk, project, way);
		if (way !== "label" && isOwnProject(project, factory)) {
			walk.say(
				"This is the factory's own repository, so I leave the rule off until the label is sure to work here.",
			);
			return [`${isOff} Go through the setup again, and then I offer it.`];
		}
		if (
			!(await walk.confirm(`Should I turn the rule "${rulesetName}" on now?`, {
				yes: `turn it on. From now on it holds back every pull request into ${project.branch} until the factory has reported on it`,
				no: "leave it off for now. That can be done another day",
			}))
		)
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
