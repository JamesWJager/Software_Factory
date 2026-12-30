import { z } from "zod";
import { checkName } from "../../../packages/contracts/src/index.js";
import type { GitHubClient } from "./client.js";
import { sha } from "./git.js";
import { inert } from "./text.js";

const runSchema = z.object({
	id: z.number(),
	external_id: z.string().nullish(),
	conclusion: z.string().nullable(),
	completed_at: z.string().nullable(),
	app: z.object({ id: z.number() }).nullable(),
});

export type FactoryCheck = {
	/** The full name of the commit the evidence is about. */
	head: string;
	/** What was decided, such as `review`. Branch rules refer to this name. */
	name: string;
	/** Identifies the evidence, so that publishing it again adds nothing. */
	evidence: string;
	/** When it was decided. An older decision never replaces a newer one. */
	decidedAt: string;
	conclusion: "success" | "failure" | "action_required";
	title: string;
	summary: string;
};

/**
 * Publishes decisions as checks on one exact commit. A new commit has none, so
 * nothing carries over to it. `appId` is the App whose token the client uses:
 * GitHub lets other Apps and workflows create checks with the same name.
 */
export function checkPublisher(
	client: GitHubClient,
	{ appId }: { appId: number },
) {
	return {
		async publish(check: FactoryCheck) {
			const { head, evidence, conclusion } = check;
			if (!sha.safeParse(head).success)
				throw Error("A check needs the exact commit it is about");
			const name = checkName(check.name);
			const existing = await client.list(
				`/commits/${head}/check-runs?check_name=${encodeURIComponent(name)}&filter=all`,
				runSchema,
				"check_runs",
			);
			const own = existing.filter((run) => run.app?.id === appId);
			const same = own.find((run) => run.external_id === evidence);
			if (same) {
				if (same.conclusion !== conclusion)
					throw Error(`${evidence} already concluded ${same.conclusion}`);
				return;
			}
			const decidedAt = new Date(check.decidedAt);
			// GitHub goes by the check that was created last.
			if (own.some((run) => new Date(run.completed_at ?? 0) > decidedAt))
				return;
			await client.send(
				"POST",
				"/check-runs",
				{
					name,
					head_sha: head,
					external_id: evidence,
					status: "completed",
					conclusion,
					completed_at: decidedAt.toISOString(),
					output: {
						title: inert(check.title).slice(0, 200),
						summary: inert(check.summary).slice(0, 60_000),
					},
				},
				z.unknown(),
			);
		},
	};
}
