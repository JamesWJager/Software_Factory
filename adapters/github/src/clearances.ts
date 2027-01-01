import { z } from "zod";
import {
	clearingLabel,
	isClearingLabel,
	mergeCheck,
} from "../../../packages/contracts/src/index.js";
import type { Proposals } from "../../../packages/pipeline/src/index.js";
import { adminAccess } from "./access.js";
import type { GitHubClient } from "./client.js";
import { GitHubError } from "./http.js";
import { lastLabeling } from "./issues.js";
import { isAgentsCommit, ticketOfBranch } from "./pulls.js";

const pullSchema = z.object({
	number: z.number(),
	head: z.object({
		sha: z.string(),
		ref: z.string(),
		// Somebody can delete their fork.
		repo: z.object({ full_name: z.string() }).nullish(),
	}),
	base: z.object({ ref: z.string() }),
	user: z.object({ login: z.string() }).nullable(),
	labels: z.array(z.object({ name: z.string() })),
});
const moveSchema = z.object({
	ref: z.string(),
	after: z.string(),
	timestamp: z.iso.datetime(),
});
const ruleSchema = z.object({
	type: z.string(),
	ruleset_source_type: z.string(),
	parameters: z
		.object({
			required_status_checks: z
				.array(z.object({ context: z.string() }))
				.optional(),
		})
		.nullish(),
});

/** What GitHub answers about a log that this App may not see. */
const unreadable = ["forbidden", "not-found"];

/**
 * Reads what a clearance depends on. `factory` are the logins of the factory's
 * Apps, and `baseBranch` is the branch that the merge rule protects.
 */
export function proposals(
	client: GitHubClient,
	{ factory, baseBranch }: { factory: string[]; baseBranch: string },
): Proposals {
	const isAdmin = adminAccess(client);
	const isHere = (repository: string | undefined) =>
		repository?.toLowerCase() === client.repository.toLowerCase();
	return {
		async open() {
			const pulls = await client.list("/pulls?state=open", pullSchema);
			const isFromFactory = ({ head, user }: z.infer<typeof pullSchema>) =>
				// Anybody can give a branch of their fork such a name.
				(isHere(head.repo?.full_name) &&
					ticketOfBranch(head.ref) !== undefined) ||
				factory.includes(user?.login ?? "");
			const own = new Set(
				pulls.filter(isFromFactory).map(({ head }) => head.sha),
			);
			return pulls.map((pull) => ({
				number: pull.number,
				head: pull.head.sha,
				branch: pull.head.ref,
				repository: pull.head.repo?.full_name,
				isLabeled: pull.labels.some(isClearingLabel),
				// A check belongs to a commit, so it would clear both.
				isFromFactory: own.has(pull.head.sha),
				isIntoDefault: pull.base.ref === baseBranch,
			}));
		},

		async labeling(pullRequest) {
			const last = await lastLabeling(client, pullRequest, clearingLabel);
			if (
				last?.event !== "labeled" ||
				last.id === undefined ||
				last.created_at === undefined
			)
				return undefined;
			const { actor, performed_via_github_app: app } = last;
			return {
				id: String(last.id),
				by: actor?.login ?? "ghost",
				at: new Date(last.created_at),
				// An App that acts for an admin can do so without them seeing it.
				isByAdmin:
					actor?.type === "User" && !app && (await isAdmin(actor.login)),
			};
		},

		async headsOf({ branch, repository }) {
			if (repository === undefined) return [];
			const ref = `refs/heads/${branch}`;
			const source = isHere(repository) ? client : client.at(repository);
			// GitHub keeps this log itself. Its first page has the latest moves.
			const moves = await source
				.get(`/activity?ref=${encodeURIComponent(ref)}`, moveSchema.array())
				.catch((error) => {
					if (error instanceof GitHubError && unreadable.includes(error.kind))
						return [];
					throw error;
				});
			return moves
				.filter((move) => move.ref === ref)
				.map(({ after, timestamp }) => ({
					head: after,
					since: new Date(timestamp),
				}));
		},

		async removeLabel(pullRequest) {
			await client
				.send(
					"DELETE",
					`/issues/${pullRequest}/labels/${encodeURIComponent(clearingLabel)}`,
					undefined,
					z.unknown(),
				)
				.catch((error) => {
					if (!(error instanceof GitHubError) || error.kind !== "not-found")
						throw error;
				});
		},

		isByAgent: (head) => isAgentsCommit(client, head),

		async isRuleFromAbove() {
			const rules = await client.list(
				`/rules/branches/${encodeURIComponent(baseBranch)}`,
				ruleSchema,
			);
			return rules.some(
				({ ruleset_source_type: source, parameters }) =>
					source !== "Repository" &&
					parameters?.required_status_checks?.some(
						({ context }) => context === mergeCheck,
					),
			);
		},
	};
}
