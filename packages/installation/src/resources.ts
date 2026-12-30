import type { ProjectConfig } from "../../config/src/index.js";
import { mergeCheck } from "../../contracts/src/index.js";
import { ticketStates } from "../../lifecycle/src/index.js";
import { digest } from "./files.js";

/** Holds the App keys. Only trusted jobs, which run no agent's code, use it. */
export const trustedEnvironment = "factory-trusted";
/** Holds what agents need, which is never a GitHub credential. */
export const agentEnvironment = "factory-agents";
export const rulesetName = "Software Factory";
export const workflowPath = ".github/workflows/software-factory.yml";

/** The project's current GitHub settings, as read by an adapter. */
export type CurrentResources = {
	repository: string;
	defaultBranch: string;
	labels: { name: string }[];
	environments: {
		name: string;
		/** Branches whose jobs may use it, or "any". */
		branches: string[] | "any";
		secrets: string[];
	}[];
	/** Nothing when the owner's GitHub plan does not offer rulesets. */
	rulesets:
		| {
				name: string;
				isActive: boolean;
				/** Which App each required check must come from. */
				requiredChecks: { name: string; appId: number | undefined }[];
		  }[]
		| undefined;
	actionsEnabled: boolean;
	workflows: { path: string; isActive: boolean }[];
};

type Subject = {
	name: string;
	/** Who may change it after installation. */
	owner: "project" | "factory";
	description: string;
};
/** Exactly what would be created. Approving the plan approves these values. */
export type NewResource = Subject &
	(
		| { kind: "label" }
		| { kind: "environment"; branch: string }
		| { kind: "ruleset"; check: string; appId: number }
	);
export type ResourceChange =
	| (NewResource & { action: "create"; step?: undefined })
	| (Subject & {
			kind: NewResource["kind"] | "workflow" | "secret";
			/** "unverified": GitHub was not consulted. */
			action: "unchanged" | "unverified";
			step?: undefined;
	  })
	| (Subject & {
			kind: NewResource["kind"] | "workflow" | "secret";
			action: "manual";
			/** What a person has to do. */
			step: string;
	  });

/**
 * Compares what the factory needs with what is there. It only ever adds what is
 * missing. A setting that exists but does not fit stays, and its owner is told.
 */
export function planResources(
	config: ProjectConfig,
	current: CurrentResources | undefined,
): ResourceChange[] {
	const { engineering, review } = config.identities;
	const secrets: [string | undefined, string, string][] = [
		[
			engineering?.privateKeySecret,
			"Private key of the engineering App",
			trustedEnvironment,
		],
		[
			review?.privateKeySecret,
			"Private key of the review App",
			trustedEnvironment,
		],
		[
			config.credentials.providerSecret,
			"Execution provider credential",
			agentEnvironment,
		],
	];
	return [
		...Object.entries(ticketStates).map(([name, description]) =>
			planLabel(name, description, current),
		),
		planEnvironment(
			trustedEnvironment,
			"App keys, for jobs that run no agent's code",
			current,
		),
		planEnvironment(agentEnvironment, "What agents need to run", current),
		planRuleset(review?.appId, current),
		planWorkflow(current),
		...secrets.flatMap(([name, description, environment]) =>
			name ? [planSecret(name, description, environment, current)] : [],
		),
	];
}

function planLabel(
	name: string,
	description: string,
	current: CurrentResources | undefined,
): ResourceChange {
	const change = { kind: "label" as const, name, description };
	if (!current) return { ...change, owner: "factory", action: "unverified" };
	// GitHub treats names that differ only in case as the same label.
	return current.labels.some((label) => label.name.toLowerCase() === name)
		? { ...change, owner: "project", action: "unchanged" }
		: { ...change, owner: "factory", action: "create" };
}

function planEnvironment(
	name: string,
	description: string,
	current: CurrentResources | undefined,
): ResourceChange {
	const change = {
		kind: "environment" as const,
		name,
		owner: "factory" as const,
		description,
	};
	if (!current) return { ...change, action: "unverified" };
	const branch = current.defaultBranch;
	const existing = current.environments.find((other) => other.name === name);
	// Without a single branch nothing can use it: an interrupted setup.
	if (!existing || existing.branches.length === 0)
		return { ...change, action: "create", branch };
	return existing.branches.length === 1 && existing.branches[0] === branch
		? { ...change, action: "unchanged" }
		: {
				...change,
				owner: "project",
				action: "manual",
				step: `Let only the branch ${branch} use this environment. Otherwise a pull request can read its secrets`,
			};
}

function planRuleset(
	appId: number | undefined,
	current: CurrentResources | undefined,
): ResourceChange {
	const change = {
		kind: "ruleset" as const,
		name: rulesetName,
		owner: "factory" as const,
		description: `Pull requests into the default branch need "${mergeCheck}" from the review App`,
	};
	const manual = (step: string) =>
		({ ...change, owner: "project", action: "manual", step }) as const;
	if (!current) return { ...change, action: "unverified" };
	if (appId === undefined)
		return manual("Configure the review App first, then run this again");
	if (!current.rulesets)
		return manual(
			`This repository's GitHub plan does not offer rulesets. Merge only when "${mergeCheck}" passed on the latest commit`,
		);
	const existing = current.rulesets.find((other) => other.name === rulesetName);
	if (!existing)
		return { ...change, action: "create", check: mergeCheck, appId };
	if (
		!existing.requiredChecks.some(
			(check) => check.name === mergeCheck && check.appId === appId,
		)
	)
		return manual(
			`Make this ruleset require "${mergeCheck}" from the App ${appId}, or rename it and run this again`,
		);
	return existing.isActive
		? { ...change, action: "unchanged" }
		: manual(
				"Turn on this ruleset once the factory works on a test ticket. From then on it also holds back pull requests by people",
			);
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
	return existing.isActive
		? { ...change, action: "unchanged" }
		: manual("Turn on this workflow. Somebody turned it off");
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
	const existing = current?.environments.find(
		(other) => other.name === environment,
	);
	return existing?.secrets.includes(name)
		? { ...change, action: "unchanged" }
		: {
				...change,
				action: "manual",
				step: `Add this secret to the environment ${environment}`,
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
