import { z } from "zod";
import type { RuleReader } from "../../../packages/pipeline/src/index.js";
import type { BranchRule } from "../../../packages/policy/src/index.js";
import type { GitHubClient } from "./client.js";
import { GitHubError } from "./http.js";

/** One rule of a ruleset, as far as it is about checks. */
export const ruleSchema = z.object({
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
		.nullish(),
});

/** What several rules require together. */
export function requirementsOf(
	rules: z.infer<typeof ruleSchema>[],
): BranchRule {
	const required = rules.flatMap(({ type, parameters }) =>
		type === "required_status_checks" && parameters ? [parameters] : [],
	);
	return {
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

const activeSchema = ruleSchema.extend({ ruleset_id: z.number().optional() });
const rulesetSchema = z.object({
	current_user_can_bypass: z.string().nullish(),
});

/**
 * Whether the App that asks could get around a rule. GitHub applies such an
 * exception by itself when that App merges. No answer counts as a yes.
 */
async function canBypass(
	client: GitHubClient,
	rules: z.infer<typeof activeSchema>[],
) {
	const ids = new Set(rules.map(({ ruleset_id: id }) => id));
	for (const id of ids) {
		if (id === undefined) return true;
		const { current_user_can_bypass: answer } = await client
			.get(`/rulesets/${id}`, rulesetSchema)
			.catch((error): z.infer<typeof rulesetSchema> => {
				if (isHidden(error)) return {};
				throw error;
			});
		if (answer !== "never") return true;
	}
	return false;
}
const isHidden = (error: unknown) =>
	error instanceof GitHubError &&
	["forbidden", "not-found"].includes(error.kind);

/**
 * Reads the rules that are active for a branch, wherever they come from. An App
 * needs no permission for that. GitHub leaves out rulesets that are turned off,
 * and the older kind of branch protection.
 */
export const ruleReader = (
	client: GitHubClient,
	branch: string,
): RuleReader => ({
	branch,
	async read() {
		const path = `/rules/branches/${encodeURIComponent(branch)}`;
		const rules = await client.list(path, activeSchema).catch((error) => {
			if (isHidden(error)) return undefined;
			throw error;
		});
		return (
			rules && {
				...requirementsOf(rules),
				canBypass: await canBypass(client, rules),
			}
		);
	},
});
