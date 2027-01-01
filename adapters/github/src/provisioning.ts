import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import type { ProjectConfig } from "../../../packages/config/src/index.js";
import {
	agentEnvironment,
	trustedEnvironment,
} from "../../../packages/distribution/src/index.js";
import {
	type CurrentResources,
	changesOf,
	type NewResource,
	planProvisioning,
	rulesetName,
	switchAccess,
	turnRulesetOn,
} from "../../../packages/installation/src/index.js";
import type { GitHubClient } from "./client.js";
import { GitHubError } from "./http.js";

const repositorySchema = z.object({
	full_name: z.string(),
	default_branch: z.string(),
});
const named = z.object({ name: z.string() });
const labelSchema = named.extend({
	color: z.string(),
	description: z.string().nullable(),
});
const environmentSchema = z.object({
	name: z.string(),
	deployment_branch_policy: z
		.object({ custom_branch_policies: z.boolean() })
		.nullish(),
});
const branchPolicySchema = z.object({
	name: z.string(),
	type: z.string().optional(),
});
const rulesetSchema = z.object({
	id: z.number(),
	name: z.string(),
	enforcement: z.string(),
	target: z.string().optional(),
	conditions: z
		.object({
			ref_name: z.object({
				include: z.array(z.string()),
				exclude: z.array(z.string()),
			}),
		})
		.partial()
		.nullish(),
	rules: z
		.array(
			z.object({
				type: z.string(),
				parameters: z
					.object({
						strict_required_status_checks_policy: z.boolean(),
						required_status_checks: z.array(
							z.object({
								context: z.string(),
								integration_id: z.number().nullish(),
							}),
						),
					})
					.partial()
					.optional(),
			}),
		)
		.optional(),
});

/** Refusals that say something about this repository, not about the network. */
export const isRefusal = (error: unknown): error is GitHubError =>
	error instanceof GitHubError &&
	["forbidden", "not-found", "invalid", "conflict"].includes(error.kind);
const orNothing = (error: unknown) => {
	if (isRefusal(error)) return undefined;
	throw error;
};

/** Reads the settings the factory depends on. It changes nothing. */
export async function readResources(
	client: GitHubClient,
): Promise<CurrentResources> {
	const repository = await client.get("", repositorySchema);
	const { full_name, default_branch: defaultBranch } = repository;
	const [labels, environments, ruleset, variables, actions, workflows] =
		await Promise.all([
			client.list("/labels", labelSchema),
			readEnvironments(client),
			readRuleset(client, defaultBranch),
			client.list("/actions/variables", named, "variables").catch(orNothing),
			client.get("/actions/permissions", z.object({ enabled: z.boolean() })),
			client.list(
				"/actions/workflows",
				z.object({ path: z.string(), state: z.string() }),
				"workflows",
			),
		]);
	return {
		repository: full_name,
		defaultBranch,
		labels,
		environments,
		ruleset,
		variables: variables?.map(({ name }) => name),
		actionsEnabled: actions.enabled,
		workflows,
	};
}

const environmentPath = (name: string) =>
	`/environments/${encodeURIComponent(name)}`;

async function readEnvironments(client: GitHubClient) {
	const found = await client
		.list("/environments", environmentSchema, "environments")
		.catch(orNothing);
	const ours = [trustedEnvironment, agentEnvironment];
	return (
		found &&
		Promise.all(
			found
				.filter(({ name }) => ours.includes(name.toLowerCase()))
				.map(async ({ name, deployment_branch_policy: policy }) => {
					const path = environmentPath(name);
					const policies = policy?.custom_branch_policies
						? await client.list(
								`${path}/deployment-branch-policies`,
								branchPolicySchema,
								"branch_policies",
							)
						: undefined;
					const secrets = await client
						.list(`${path}/secrets`, named, "secrets")
						.catch(orNothing);
					return {
						name,
						branches:
							policies?.map((branch) =>
								branch.type === "tag" ? `tag ${branch.name}` : branch.name,
							) ?? ("any" as const),
						secrets: secrets?.map((secret) => secret.name),
					};
				}),
		)
	);
}

/** Where GitHub keeps the factory's ruleset, if there is one. */
async function findRuleset(client: GitHubClient) {
	const found = await client.list("/rulesets", rulesetSchema).catch(orNothing);
	if (!found) return "not-offered";
	const listed = found.find((ruleset) => ruleset.name === rulesetName);
	return listed ? { path: `/rulesets/${listed.id}` } : "missing";
}

async function readRuleset(
	client: GitHubClient,
	defaultBranch: string,
): Promise<CurrentResources["ruleset"]> {
	const found = await findRuleset(client);
	if (typeof found === "string") return found;
	// The list leaves out the rules.
	const { target, conditions, enforcement, rules } = await client.get(
		found.path,
		rulesetSchema,
	);
	const { include = [], exclude = [] } = conditions?.ref_name ?? {};
	const names = ["~DEFAULT_BRANCH", "~ALL", `refs/heads/${defaultBranch}`];
	const isCovered =
		target === "branch" &&
		include.some((pattern) => names.includes(pattern)) &&
		// A pattern could match the branch, so only plain names are harmless.
		!exclude.some((name) => names.includes(name) || /[*?[]/.test(name));
	const required = (isCovered ? (rules ?? []) : []).flatMap(
		({ type, parameters }) =>
			type === "required_status_checks" && parameters ? [parameters] : [],
	);
	return {
		isActive: enforcement === "active",
		requiresUpToDate: required.some(
			({ strict_required_status_checks_policy: strict }) => strict,
		),
		requiredChecks: required.flatMap(({ required_status_checks: checks }) =>
			(checks ?? []).map((check) => ({
				name: check.context,
				appId: check.integration_id ?? undefined,
			})),
		),
	};
}

async function create(client: GitHubClient, resource: NewResource) {
	const { kind, name, settings } = resource;
	const send = (method: "POST" | "PUT", path: string, body: object) =>
		client.send(method, path, body, z.unknown());
	if (kind === "label") await send("POST", "/labels", { name, ...settings });
	else if (kind === "ruleset")
		await send("POST", "/rulesets", { name, ...settings });
	else if (kind === "variable")
		await send("POST", "/actions/variables", { name, ...settings });
	else {
		const path = environmentPath(name);
		// Sending it for one that exists would replace its other protections.
		if (settings) await send("PUT", path, settings);
		await send("POST", `${path}/deployment-branch-policies`, {
			name: resource.branch,
			type: "branch",
		});
	}
}

async function planAsApproved(
	client: GitHubClient,
	config: ProjectConfig,
	approval: string,
) {
	const plan = planProvisioning(config, await readResources(client));
	if (plan.digest !== approval)
		throw Error("The plan changed since it was approved. Preview it again");
	return plan;
}

/**
 * Carries the plan out, if `approval` names it as it is now. What GitHub refuses
 * is reported, and the rest goes on. Ends by reading everything again, so the
 * answer describes what is there rather than what was attempted.
 */
export async function provision(input: {
	client: GitHubClient;
	config: ProjectConfig;
	approval: string;
}) {
	const { client, config, approval } = input;
	const approved = await planAsApproved(client, config, approval);
	const refused: { kind: string; name: string; reason: string }[] = [];
	for (const resource of changesOf(approved)) {
		try {
			if (resource.action === "create") await create(client, resource);
			else
				await client.send(
					"PATCH",
					`/labels/${encodeURIComponent(resource.name)}`,
					resource.settings,
					z.unknown(),
				);
		} catch (error) {
			if (!isRefusal(error)) throw error;
			const { kind, name } = resource;
			const isVariable = kind === "variable";
			// A person added it meanwhile, and decided what it says.
			if (isVariable && error.kind === "conflict") continue;
			const needsAccess =
				isVariable && ["forbidden", "not-found"].includes(error.kind);
			const advice = needsAccess ? `. ${switchAccess}` : "";
			refused.push({ kind, name, reason: `${error.message}${advice}` });
		}
	}
	return {
		plan: planProvisioning(config, await readResources(client)),
		refused,
	};
}

/**
 * Turns on the factory's ruleset, if `approval` names the plan as it is now.
 * `provision` never does this, because it decides who can merge. Nothing else
 * about the ruleset may change, so this compares it with what it was.
 */
export async function activateRuleset(input: {
	client: GitHubClient;
	config: ProjectConfig;
	approval: string;
}) {
	const { client, config, approval } = input;
	const { resources } = await planAsApproved(client, config, approval);
	const ruleset = resources.find(({ kind }) => kind === "ruleset");
	const found = await findRuleset(client);
	if (ruleset?.step !== turnRulesetOn || typeof found === "string")
		throw Error(`The ruleset cannot be turned on as it is: ${ruleset?.step}`);
	const read = async () => {
		const { enforcement, updated_at, ...rest } = await client.get(
			found.path,
			z.looseObject({ enforcement: z.string(), updated_at: z.unknown() }),
		);
		return { isActive: enforcement === "active", rest };
	};
	const before = await read();
	await client.send("PUT", found.path, { enforcement: "active" }, z.unknown());
	const after = await read();
	if (!after.isActive)
		throw Error("GitHub took the change, but the ruleset is still off");
	if (!isDeepStrictEqual(after.rest, before.rest))
		throw Error(
			`GitHub turned the ruleset "${rulesetName}" on and changed more than that. Check it in the settings of the repository`,
		);
}
