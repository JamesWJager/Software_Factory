import { namedPermissions } from "../../../../adapters/github/src/auth.js";
import type { ProjectConfig } from "../../../../packages/config/src/index.js";
import {
	clearingLabel,
	mergeCheck,
} from "../../../../packages/contracts/src/index.js";
import {
	workflowPath,
	writtenSecrets,
} from "../../../../packages/distribution/src/index.js";
import { rulesetName } from "../../../../packages/installation/src/index.js";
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

const branch = "upgrade-software-factory";

/**
 * What the owner does after the files are written, in the order that leaves
 * nothing half upgraded. It names only what this upgrade needs.
 */
export function stepsFor({
	config,
	needs,
	workflow,
	changed,
	repository,
}: {
	config: ProjectConfig;
	needs: Needs;
	/** The workflow that the project runs until the merge. */
	workflow: string;
	/** The files that the upgrade writes. */
	changed: string[];
	/** Its name on GitHub, when the project's folder says so. */
	repository: string | undefined;
}): Step[] {
	const page = (path: string) =>
		repository && { page: `https://github.com/${repository}/${path}` };
	// Without its secrets, the workflow only checks itself when somebody starts it.
	const isAtWork = writtenSecrets(workflow) !== undefined;
	const hasRule = config.identities.review !== undefined;
	const takesLabel = workflow.includes(clearingLabel);
	const { masterSwitch, permissions } = needs;

	const propose: Step = {
		title: "Put the files into a pull request, and leave it open",
		why: "The new version starts to work when you merge it, and a few things come first.",
		commands: [
			`git switch -c ${branch}`,
			`git add ${changed.join(" ")}`,
			'git commit -m "Upgrade Software Factory"',
			`git push -u origin ${branch}`,
		],
		todo: [
			"Open the pull request on GitHub.",
			...(isAtWork && hasRule && takesLabel
				? [
						`Only if the rule "${rulesetName}" is on: add the label ${clearingLabel} to the pull request, as an admin. In a public repository, also write any comment on it. Then wait until the check "${mergeCheck}" has passed. This lets these files in without a review by the factory, and the rule stays on. Do it now, because the factory can't answer the label while it is stopped.`,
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
		],
		...page(`actions/workflows/${workflowPath.split("/").at(-1)}`),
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
				...page(`actions/workflows/${workflowPath.split("/").at(-1)}`),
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
		todo:
			hasRule && !takesLabel
				? [
						`Only if the rule "${rulesetName}" is on: turn it off for this one merge, because your version has no other way to let your own pull request in. Open "Settings", "Rules", "Rulesets" and "${rulesetName}", set "Enforcement status" to Disabled, and save.`,
						"Merge the pull request.",
						"If you turned the rule off, set it back to Active and save.",
					]
				: ["Merge the pull request."],
		...(hasRule && !takesLabel && page("settings/rules")),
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
		...page(`actions/workflows/${workflowPath.split("/").at(-1)}`),
	};
	return [
		propose,
		...(isAtWork ? [finish, stop] : []),
		...permit,
		merge,
		...(isAtWork ? [resume] : []),
	];
}
