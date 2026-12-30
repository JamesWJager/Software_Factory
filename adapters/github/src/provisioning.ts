import { z } from "zod";
import type { ProjectConfig } from "../../../packages/config/src/index.js";
import {
	type CurrentResources,
	type NewResource,
	planProvisioning,
	rulesetName,
} from "../../../packages/installation/src/index.js";
import type { GitHubClient } from "./client.js";
import { GitHubError } from "./http.js";

const repositorySchema = z.object({
	full_name: z.string(),
	default_branch: z.string(),
});
const named = z.object({ name: z.string() });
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
const isRefusal = (error: unknown): error is GitHubError =>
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
	const [repository, labels, environments, rulesets, actions, workflows] =
		await Promise.all([
			client.get("", repositorySchema),
			client.list("/labels", named),
			readEnvironments(client),
			readRulesets(client),
			client.get("/actions/permissions", z.object({ enabled: z.boolean() })),
			client.list(
				"/actions/workflows",
				z.object({ path: z.string(), state: z.string() }),
				"workflows",
			),
		]);
	return {
		repository: repository.full_name,
		defaultBranch: repository.default_branch,
		labels: labels.map(({ name }) => ({ name })),
		environments,
		rulesets: rulesets?.map(({ name, enforcement, ...ruleset }) => ({
			name,
			isActive: enforcement === "active",
			requiredChecks: coversDefaultBranch(ruleset, repository.default_branch)
				? (ruleset.rules ?? []).flatMap(({ type, parameters }) =>
						type === "required_status_checks"
							? (parameters?.required_status_checks ?? []).map((check) => ({
									name: check.context,
									appId: check.integration_id ?? undefined,
								}))
							: [],
					)
				: [],
		})),
		actionsEnabled: actions.enabled,
		workflows: workflows.map(({ path, state }) => ({
			path,
			isActive: state === "active",
		})),
	};
}

async function readEnvironments(client: GitHubClient) {
	const found =
		(await client
			.list("/environments", environmentSchema, "environments")
			.catch(orNothing)) ?? [];
	return Promise.all(
		found.map(async ({ name, deployment_branch_policy: policy }) => {
			const path = `/environments/${encodeURIComponent(name)}`;
			const branches = policy?.custom_branch_policies
				? (
						await client.list(
							`${path}/deployment-branch-policies`,
							branchPolicySchema,
							"branch_policies",
						)
					).map((branch) =>
						branch.type === "tag" ? `tag ${branch.name}` : branch.name,
					)
				: ("any" as const);
			const secrets = await client.list(`${path}/secrets`, named, "secrets");
			return { name, branches, secrets: secrets.map((secret) => secret.name) };
		}),
	);
}

async function readRulesets(client: GitHubClient) {
	const found = await client.list("/rulesets", rulesetSchema).catch(orNothing);
	return (
		found &&
		Promise.all(
			// The list leaves out the rules, and only one of them matters here.
			found.map((ruleset) =>
				ruleset.name === rulesetName
					? client.get(`/rulesets/${ruleset.id}`, rulesetSchema)
					: ruleset,
			),
		)
	);
}

function coversDefaultBranch(
	{
		target,
		conditions,
	}: Pick<z.infer<typeof rulesetSchema>, "target" | "conditions">,
	branch: string,
) {
	const { include = [], exclude = [] } = conditions?.ref_name ?? {};
	const covering = ["~DEFAULT_BRANCH", "~ALL", `refs/heads/${branch}`];
	return (
		target === "branch" &&
		include.some((pattern) => covering.includes(pattern)) &&
		!exclude.length
	);
}

const labelColor = "c5def5";

async function create(client: GitHubClient, resource: NewResource) {
	const { name } = resource;
	switch (resource.kind) {
		case "label": {
			const { description } = resource;
			const body = { name, description, color: labelColor };
			await client.send("POST", "/labels", body, z.unknown());
			return;
		}
		case "environment": {
			const path = `/environments/${encodeURIComponent(name)}`;
			await client.send(
				"PUT",
				path,
				{
					deployment_branch_policy: {
						protected_branches: false,
						custom_branch_policies: true,
					},
				},
				z.unknown(),
			);
			await client.send(
				"POST",
				`${path}/deployment-branch-policies`,
				{ name: resource.branch, type: "branch" },
				z.unknown(),
			);
			return;
		}
		case "ruleset":
			await client.send(
				"POST",
				"/rulesets",
				{
					name,
					target: "branch",
					// Turning it on is the owner's decision, once the factory works.
					enforcement: "disabled",
					conditions: {
						ref_name: { include: ["~DEFAULT_BRANCH"], exclude: [] },
					},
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
								strict_required_status_checks_policy: true,
								required_status_checks: [
									{ context: resource.check, integration_id: resource.appId },
								],
							},
						},
					],
				},
				z.unknown(),
			);
	}
}

/**
 * Creates what is missing, if `approval` names the plan as it is now. What
 * GitHub refuses is reported, and the rest goes on. Ends by reading everything
 * again, so the answer describes what is there rather than what was attempted.
 */
export async function provision(input: {
	client: GitHubClient;
	config: ProjectConfig;
	approval: string;
}) {
	const { client, config, approval } = input;
	const approved = planProvisioning(config, await readResources(client));
	if (approved.digest !== approval)
		throw Error("The plan changed since it was approved. Preview it again");
	const refused: { kind: string; name: string; reason: string }[] = [];
	for (const resource of approved.resources) {
		if (resource.action !== "create") continue;
		try {
			await create(client, resource);
		} catch (error) {
			if (!isRefusal(error)) throw error;
			const { kind, name } = resource;
			refused.push({ kind, name, reason: error.message });
		}
	}
	return {
		plan: planProvisioning(config, await readResources(client)),
		refused,
	};
}
