import { namedPermissions } from "../../../../adapters/github/src/auth.js";
import type { ProjectConfig } from "../../../../packages/config/src/index.js";
import {
	clearingLabel,
	mergeCheck,
} from "../../../../packages/contracts/src/index.js";
import {
	withoutAdjustments,
	workflowPath,
	writtenSecrets,
} from "../../../../packages/distribution/src/index.js";
import {
	lockPath,
	manifestPath,
	rulesetName,
} from "../../../../packages/installation/src/index.js";
import type { Needs } from "./needs.js";

/** Something the owner does on GitHub, or with Git, before or after the merge. */
export type Step = {
	title: string;
	why: string;
	/** What to do, in order. */
	todo: string[];
	commands?: string[];
	page?: string;
};

/** All that an upgrade can write. Git leaves out what did not change. */
const written = [lockPath, workflowPath, manifestPath].join(" ");
const actions = `actions/workflows/${workflowPath.split("/").at(-1)}`;

/**
 * What the owner does after the files are written, in the order that leaves
 * nothing half upgraded. It names only what this upgrade needs.
 */
export function stepsFor({
	config,
	needs,
	workflow,
	revision,
	repository,
}: {
	config: ProjectConfig;
	needs: Needs;
	/** The workflow that the project runs until the merge. */
	workflow: string;
	/** The commit of the new version. */
	revision: string;
	/** Its name on GitHub, when the project's folder says so. */
	repository: string | undefined;
}): Step[] {
	const page = (path: string) =>
		repository && { page: `https://github.com/${repository}/${path}` };
	// Without its secrets, the workflow only checks itself when somebody starts it.
	const isAtWork = writtenSecrets(workflow) !== undefined;
	const hasRule = config.identities.review !== undefined;
	// Not in a comment, which says nothing about what the version can do.
	const takesLabel = withoutAdjustments(workflow)?.includes(clearingLabel);
	// Each upgrade gets its own, because the last one may still be there.
	const branch = `upgrade-software-factory-${revision.slice(0, 7)}`;
	const { masterSwitch, permissions } = needs;

	const propose: Step = {
		title: "Put the files into a pull request, and leave it open",
		why: "The new version starts to work when you merge it, and a few things come first.",
		commands: [
			`git switch -c ${branch}`,
			`git add ${written}`,
			`git commit -m "Upgrade Software Factory" -- ${written}`,
			`git push -u origin ${branch}`,
		],
		todo: [
			"Open the pull request on GitHub.",
			...(isAtWork && hasRule && takesLabel
				? [
						`Only if the rule "${rulesetName}" is on: add the label ${clearingLabel} to the pull request, as an admin. In a public repository, also write any comment on it. This lets these files in without a review by the factory, and the rule stays on. Do it now, because the factory can't answer the label while it is stopped. Wait until your project's own checks and then "${mergeCheck}" have passed. If that one has not passed ten minutes after the others, go on anyway. The step for the merge says what to do then.`,
					]
				: []),
		],
	};
	const finish: Step = {
		title: "Let the work under way end",
		why: "What an agent finishes while the factory is stopped can be lost, and it has cost money by then.",
		todo: [
			'Open "Actions" and choose "Software Factory" on the left.',
			"Wait until no run in the list is queued or in progress.",
			"If the latest run is red, open it and read why. Something may have been missing already, such as a permission, and the new version needs it too.",
		],
		...page(actions),
	};
	const stop: Step = masterSwitch
		? {
				title: "Stop the factory, so that no new work starts",
				why: "Otherwise a ticket could begin with one version and go on with the other.",
				todo: [
					'Open "Settings", "Secrets and variables", "Actions", and the tab "Variables".',
					`Set ${masterSwitch} to false. If it is not in the list, add it with that value.`,
				],
				...page("settings/variables/actions"),
			}
		: {
				title: "Stop the factory, so that no new work starts",
				why: "Otherwise a ticket could begin with one version and go on with the other. Your version has no switch for this yet, so you disable its workflow.",
				todo: [
					'Open "Actions" and choose "Software Factory" on the left.',
					'Press the button with the three dots at the top right, and choose "Disable workflow".',
				],
				...page(actions),
			};
	const permit = permissions.map(
		({ identity, appId, permissions: missing }): Step => ({
			title: `Give your ${identity} App its new permission: ${namedPermissions(missing)}`,
			why: "Without it, the new version holds all its work. It takes two places on GitHub, and the second one is easy to miss.",
			todo: [
				`On the App's own page: open https://github.com/settings/apps and press "Edit" beside the App with the ID ${appId}. Under "Permissions & events", open "Repository permissions", choose what the title of this step says, and save.`,
				'Where the App is installed: open https://github.com/settings/installations and press "Configure" beside the same App. GitHub asks you there to review the new permission. Accept it.',
				"Look at the list of permissions on that second page. The new one has to be in it. If it was there from the start, this step is done.",
				"If the App belongs to an organization, you find both places in the settings of the organization instead.",
			],
		}),
	);
	const merge: Step = {
		title: "Merge the pull request",
		why: "From here on, the project uses the new version.",
		todo: hasRule
			? [
					`Press "Merge pull request". ${takesLabel ? "With the label from before, that works while the rule is on." : `If the rule "${rulesetName}" is off, that is all.`}`,
					`Only if the rule "${rulesetName}" ${takesLabel ? "still holds it back" : "is on. Your version has no other way to let your own pull request in"}: turn it off for this one merge. Open "Settings", "Rules", "Rulesets" and "${rulesetName}", set "Enforcement status" to Disabled, and save. Merge, set it back to Active, and save again.`,
				]
			: ['Press "Merge pull request".'],
		...(hasRule && page("settings/rules")),
	};
	const resume: Step = {
		title: "Turn the factory on again, and see whether it starts",
		why: "A run that ends green shows that the new version can sign in with your Apps. A red one says what is missing.",
		todo: [
			masterSwitch
				? `Set ${masterSwitch} to true, in the same place as before.`
				: 'Open "Actions" and "Software Factory" again, and press "Enable workflow".',
			'Open "Actions", choose "Software Factory", and press "Run workflow". It also goes on with tickets that you approved before, and that costs money as usual.',
		],
		...page(actions),
	};
	return [
		propose,
		...(isAtWork ? [finish, stop] : []),
		...permit,
		merge,
		...(isAtWork ? [resume] : []),
	];
}
