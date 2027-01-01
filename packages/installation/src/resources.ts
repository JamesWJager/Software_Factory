import type { ProjectConfig } from "../../config/src/index.js";
import { clearingLabel, mergeCheck } from "../../contracts/src/index.js";
import {
	agentEnvironment,
	credentialsOf,
	trustedEnvironment,
	workflowPath,
} from "../../distribution/src/index.js";
import { type TicketState, ticketStates } from "../../lifecycle/src/index.js";
import { switches } from "../../switches/src/index.js";
import { digest } from "./files.js";

export const rulesetName = "Software Factory";
/** What is left to do for a ruleset that is as it should be. */
export const turnRulesetOn = `Turn on this ruleset once the factory works on a test ticket. It then also holds back pull requests by people. An admin can let each one through with the label ${clearingLabel}`;

/**
 * The color of a label says who has to act. Within a group the brightness tells
 * the states apart. The green leans to blue, for people who can't tell it from
 * red otherwise. The text stays readable in GitHub's light and dark theme.
 */
export const labelColors: Record<TicketState, string> = {
	// Yellow to red: a person has to act, and the stronger the more urgent.
	"needs-triage": "fef2c0",
	"needs-info": "fbca04",
	"needs-approval": "f9913d",
	"ready-for-human": "c93c0a",
	// Blue: agents write code, or are about to.
	"ready-for-agent": "c2e0ff",
	"in-progress": "4c9df5",
	"needs-rework": "0a3d8f",
	// Purple: the factory checks the work.
	"in-review": "7345c4",
	verifying: "d0b0ff",
	// Green: it passed.
	"ready-to-merge": "0a7d5c",
	completed: "b0f0dd",
	// Dark gray: it stands still until another ticket is done.
	blocked: "3d444d",
};
/** Pink, like no state of a ticket: an admin took a decision of their own. */
export const clearingColor = "ff9bce";
export const clearingDescription =
	"An admin lets this commit in without a factory review. A new commit needs the label again";
/** What every label of the factory got before each state had its own color. */
const formerColor = "c5def5";
/** What GitHub gives a label that is created without a color. */
const gitHubColor = "ededed";

/** The project's current GitHub settings, as read by an adapter. */
export type CurrentResources = {
	repository: string;
	defaultBranch: string;
	labels: { name: string; color: string; description: string | null }[];
	/** The factory's environments. Nothing when GitHub did not let us read them. */
	environments:
		| {
				name: string;
				/** Branches whose jobs may use it, or "any". */
				branches: string[] | "any";
				/** Nothing when their names could not be read. */
				secrets: string[] | undefined;
		  }[]
		| undefined;
	/** The factory's ruleset, if there is one and GitHub's plan offers them. */
	ruleset:
		| "missing"
		| "not-offered"
		| {
				isActive: boolean;
				/** What it requires on the default branch, and from which App. */
				requiredChecks: { name: string; appId: number | undefined }[];
				/** Whether a branch must contain the latest commit first. */
				requiresUpToDate: boolean;
		  };
	/** Names of its variables. Nothing when GitHub did not let us read them. */
	variables: string[] | undefined;
	actionsEnabled: boolean;
	workflows: { path: string; state: string }[];
};

type Subject = {
	name: string;
	/**
	 * "factory" creates it. Whatever exists belongs to the project, also when an
	 * earlier run created it. The factory changes nothing about it, except the
	 * color of a label for which nobody chose one.
	 */
	owner: "project" | "factory";
	description: string;
};
const branchPolicy = {
	deployment_branch_policy: {
		protected_branches: false,
		custom_branch_policies: true,
	},
};
/**
 * Exactly what would be sent to GitHub. The plan's digest covers it, so an
 * approval does too, and an adapter adds nothing of its own.
 */
export type NewResource = Subject &
	(
		| { kind: "label"; settings: { color: string; description: string } }
		| {
				kind: "environment";
				/** Nothing when it exists and only lacks its branch. */
				settings: typeof branchPolicy | undefined;
				branch: string;
		  }
		| { kind: "ruleset"; settings: ReturnType<typeof rulesetSettings> }
		| { kind: "variable"; settings: { value: string } }
	);
/** A label that exists, under the name it has there, and its new color. */
export type Recoloring = Subject & {
	kind: "label";
	settings: { color: string };
};
type Kind = NewResource["kind"] | "app" | "workflow" | "secret";
export type ResourceChange =
	| (NewResource & { action: "create"; step?: undefined })
	| (Recoloring & { action: "update"; step?: undefined })
	| (Subject & { kind: Kind; action: "unchanged"; step?: undefined })
	/** GitHub was not consulted, or cannot tell. */
	| (Subject & { kind: Kind; action: "unverified"; step?: string })
	/** `step` is what a person has to do. */
	| (Subject & { kind: Kind; action: "manual"; step: string });

function rulesetSettings(
	check: string,
	appId: number,
	requireUpToDate: boolean,
) {
	return {
		target: "branch",
		// Turning it on is the owner's decision, once the factory works.
		enforcement: "disabled",
		conditions: { ref_name: { include: ["~DEFAULT_BRANCH"], exclude: [] } },
		rules: [
			{
				type: "pull_request",
				parameters: {
					required_approving_review_count: 0,
					dismiss_stale_reviews_on_push: false,
					require_code_owner_review: false,
					require_last_push_approval: false,
					required_review_thread_resolution: false,
				},
			},
			{
				type: "required_status_checks",
				parameters: {
					strict_required_status_checks_policy: requireUpToDate,
					required_status_checks: [{ context: check, integration_id: appId }],
				},
			},
		],
	};
}

/**
 * Compares what the factory needs with what is there. It adds what is missing,
 * and colors labels for which nobody chose a color. Any other setting that
 * exists but does not fit stays, and its owner is told.
 */
export function planResources(
	config: ProjectConfig,
	current: CurrentResources | undefined,
): ResourceChange[] {
	const { engineering, review } = config.identities;
	return [
		planApp("engineering", engineering?.appId),
		planApp("review", review?.appId),
		...(Object.keys(ticketStates) as TicketState[]).map((state) =>
			planLabel(
				{
					name: state,
					description: ticketStates[state],
					color: labelColors[state],
				},
				current,
			),
		),
		...(review
			? [
					planLabel(
						{
							name: clearingLabel,
							description: clearingDescription,
							color: clearingColor,
						},
						current,
					),
				]
			: []),
		planEnvironment(
			trustedEnvironment,
			"App keys, for jobs that run no agent's code",
			current,
		),
		planEnvironment(agentEnvironment, "What agents need to run", current),
		planRuleset(config, current),
		...switches.map((about) => planSwitch(about, current)),
		planWorkflow(current),
		...credentialsOf(config).map(({ name, description, environment }) =>
			planSecret(name, description, environment, current),
		),
	];
}

function planApp(
	name: "engineering" | "review",
	appId: number | undefined,
): ResourceChange {
	const change = {
		kind: "app" as const,
		name,
		owner: "project" as const,
		description:
			name === "review"
				? "Publishes the work of the agents that review code, and the checks"
				: "Publishes the work of the agents that write code, and manages tickets",
	};
	return appId === undefined
		? {
				...change,
				action: "manual",
				step: `Create a GitHub App for the ${name} part or use the one you already have, install it on this repository, and set identities.${name}.appId`,
			}
		: {
				...change,
				action: "unverified",
				step: `Make sure the ${name} App ${appId} is installed on this repository`,
			};
}

function planLabel(
	{
		name,
		description,
		color,
	}: { name: string; description: string; color: string },
	current: CurrentResources | undefined,
): ResourceChange {
	const change = { kind: "label" as const, name, description };
	if (!current) return { ...change, owner: "factory", action: "unverified" };
	// GitHub treats names that differ only in case as the same label.
	const existing = current.labels.find(
		(label) => label.name.toLowerCase() === name,
	);
	if (!existing)
		return {
			...change,
			owner: "factory",
			action: "create",
			settings: { color, description },
		};
	const found = existing.color.toLowerCase();
	// A label of somebody else may have the former color too, but not our words.
	return found === gitHubColor ||
		(found === formerColor && existing.description === description)
		? {
				...change,
				name: existing.name,
				owner: "project",
				action: "update",
				description: `Its color changes from #${found}, which nobody chose, to #${color}`,
				settings: { color },
			}
		: { ...change, owner: "project", action: "unchanged" };
}

function planEnvironment(
	name: string,
	purpose: string,
	current: CurrentResources | undefined,
): ResourceChange {
	const change = {
		kind: "environment" as const,
		name,
		owner: "project" as const,
		description: purpose,
	};
	if (!current) return { ...change, owner: "factory", action: "unverified" };
	const { defaultBranch: branch, environments } = current;
	const limit = `Let only the branch ${branch} use it. Otherwise a pull request can read its secrets`;
	if (!environments)
		return {
			...change,
			action: "manual",
			step: `GitHub did not show its environments. Your token may lack access, or your plan may not offer them. If you create this one yourself: ${limit}`,
		};
	const existing = environments.find(
		(other) => other.name.toLowerCase() === name,
	);
	if (!existing)
		return {
			...change,
			owner: "factory",
			action: "create",
			description: `${purpose}. Then only jobs on ${branch} can use it`,
			settings: branchPolicy,
			branch,
		};
	// Nothing can use it yet, which is how an interrupted setup leaves it.
	if (existing.branches.length === 0)
		return {
			...change,
			action: "create",
			description: `${purpose}. This adds the branch ${branch} to the environment that exists`,
			settings: undefined,
			branch,
		};
	return existing.branches.length === 1 && existing.branches[0] === branch
		? { ...change, action: "unchanged" }
		: { ...change, action: "manual", step: limit };
}

const upToDateRule = "Require branches to be up to date before merging";

function planRuleset(
	{ identities, pullRequests }: ProjectConfig,
	current: CurrentResources | undefined,
): ResourceChange {
	const appId = identities.review?.appId;
	const requireUpToDate = pullRequests?.requireUpToDate ?? false;
	const change = {
		kind: "ruleset" as const,
		name: rulesetName,
		owner: "project" as const,
		description: `Pull requests into the default branch need "${mergeCheck}" from the review App`,
	};
	const manual = (step: string) =>
		({ ...change, action: "manual", step }) as const;
	if (!current) return { ...change, owner: "factory", action: "unverified" };
	if (appId === undefined)
		return manual("Configure the review App first, then run this again");
	const { ruleset } = current;
	if (ruleset === "not-offered")
		return manual(
			`GitHub does not offer rulesets here, or your token cannot see them. Merge only when "${mergeCheck}" passed on the latest commit`,
		);
	if (ruleset === "missing")
		return {
			...change,
			owner: "factory",
			action: "create",
			description: `${change.description} ${appId}. ${
				requireUpToDate
					? "They must be up to date first: safer when changes affect each other, but a merge makes the next one go through its checks, paid reviews and approval again"
					: "They can be merged while they are behind: no repeated reviews, but changes that only break together show after the merge"
			}. It starts turned off`,
			settings: rulesetSettings(mergeCheck, appId, requireUpToDate),
		};
	if (
		!ruleset.requiredChecks.some(
			(check) => check.name === mergeCheck && check.appId === appId,
		)
	)
		return manual(
			`Make this ruleset require "${mergeCheck}" from the App ${appId} on ${current.defaultBranch}, or rename it and run this again`,
		);
	if (ruleset.requiresUpToDate !== requireUpToDate)
		return manual(
			requireUpToDate
				? `Turn on "${upToDateRule}" in this ruleset, because pullRequests.requireUpToDate is on. Without it, GitHub also lets people merge a pull request that is behind`
				: `Turn off "${upToDateRule}" in this ruleset, or set pullRequests.requireUpToDate to true. Now GitHub blocks every pull request that is behind, and nobody brings it up to date`,
		);
	return ruleset.isActive
		? { ...change, action: "unchanged" }
		: manual(turnRulesetOn);
}

/** What a token needs to create a switch. */
export const switchAccess = "Your token needs write access to Variables";

/**
 * Adds a switch that is missing, so that its owner only has to change a value.
 * One that exists stays, whatever it says, because somebody decided that.
 */
function planSwitch(
	{ name, stops }: (typeof switches)[number],
	current: CurrentResources | undefined,
): ResourceChange {
	const change = {
		kind: "variable" as const,
		name,
		owner: "project" as const,
		description: `Set it to false to stop ${stops}`,
	};
	if (!current) return { ...change, owner: "factory", action: "unverified" };
	const { variables } = current;
	if (!variables)
		return {
			...change,
			action: "manual",
			step: `GitHub did not show whether this switch exists. ${switchAccess}. The factory also works without the switch, and you can add it yourself with the value true`,
		};
	// GitHub treats names that differ only in case as the same variable.
	return variables.some((other) => other.toUpperCase() === name)
		? { ...change, action: "unchanged" }
		: {
				...change,
				owner: "factory",
				action: "create",
				description: `${change.description}. It starts as true`,
				settings: { value: "true" },
			};
}

function planWorkflow(current: CurrentResources | undefined): ResourceChange {
	const change = {
		kind: "workflow" as const,
		name: workflowPath,
		owner: "factory" as const,
		description: "Starts the factory",
	};
	const manual = (step: string) =>
		({ ...change, action: "manual", step }) as const;
	if (!current) return { ...change, action: "unverified" };
	if (!current.actionsEnabled)
		return manual("Turn on GitHub Actions for this repository");
	const existing = current.workflows.find(({ path }) => path === workflowPath);
	if (!existing)
		return manual(
			`Commit and push the files that setup wrote to ${current.defaultBranch}`,
		);
	return existing.state === "active"
		? { ...change, action: "unchanged" }
		: manual(`Turn on this workflow. GitHub shows it as ${existing.state}`);
}

function planSecret(
	name: string,
	description: string,
	environment: string,
	current: CurrentResources | undefined,
): ResourceChange {
	const change = {
		kind: "secret" as const,
		name,
		owner: "project" as const,
		description,
	};
	const existing = current?.environments?.find(
		(other) => other.name.toLowerCase() === environment,
	);
	if (existing && !existing.secrets)
		return {
			...change,
			action: "unverified",
			step: `Make sure this secret is in the environment ${environment}. Your token cannot see its secrets`,
		};
	return existing?.secrets?.includes(name)
		? { ...change, action: "unchanged" }
		: {
				...change,
				action: "manual",
				step: `Add this secret to the environment ${environment} and nowhere else, because any branch can read a repository secret`,
			};
}

/** Everything setup would do on GitHub, with a digest that approves exactly it. */
export function planProvisioning(
	config: ProjectConfig,
	current: CurrentResources,
) {
	const plan = {
		version: 1 as const,
		repository: current.repository,
		resources: planResources(config, current),
	};
	return { ...plan, digest: digest(JSON.stringify(plan)) };
}
export type ProvisioningPlan = ReturnType<typeof planProvisioning>;

/** What an approval of the plan lets the factory do itself. */
export const changesOf = ({ resources }: ProvisioningPlan) =>
	resources.filter(
		(resource) => resource.action === "create" || resource.action === "update",
	);

export const resourceRow = ({
	action,
	kind,
	name,
	owner,
	description,
}: ResourceChange) =>
	`${action.padEnd(10)} ${kind} ${name} (${owner}): ${description}`;

const stepRows = (resources: ResourceChange[]) =>
	resources.flatMap(({ kind, name, step }) =>
		step ? [`  ${kind} ${name}: ${step}`] : [],
	);

export function renderProvisioning(plan: ProvisioningPlan) {
	const steps = stepRows(plan.resources);
	return [
		`GitHub settings of ${plan.repository}`,
		...plan.resources.map(resourceRow),
		...(steps.length ? ["", "Steps for you", ...steps] : []),
		"",
		`Plan ${plan.digest}`,
	].join("\n");
}
