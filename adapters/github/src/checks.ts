import { z } from "zod";
import type { GitHubClient } from "./client.js";
import { inert } from "./text.js";

const conclusions = ["success", "failure", "action_required"] as const;
const runSchema = z.object({
	id: z.number(),
	external_id: z.string().nullish(),
	conclusion: z.string().nullable(),
	app: z.object({ id: z.number() }).nullable(),
});

export type FactoryCheck = {
	/** The full name of the commit the evidence is about. */
	head: string;
	/** What was decided, such as `review`. Branch rules refer to this name. */
	name: string;
	/** Identifies the evidence, so that publishing it again adds nothing. */
	evidence: string;
	conclusion: (typeof conclusions)[number];
	title: string;
	summary: string;
};

export const checkName = (name: string) => `Factory / ${name}`;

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
			if (!/^[a-f0-9]{40}$/.test(head))
				throw Error("A check needs the exact commit it is about");
			const name = checkName(check.name);
			const existing = await client.list(
				`/commits/${head}/check-runs?check_name=${encodeURIComponent(name)}&filter=all`,
				runSchema,
				"check_runs",
			);
			const same = existing.find(
				(run) => run.app?.id === appId && run.external_id === evidence,
			);
			if (same) {
				if (same.conclusion !== conclusion)
					throw Error(`${evidence} already concluded ${same.conclusion}`);
				return;
			}
			await client.send(
				"POST",
				"/check-runs",
				{
					name,
					head_sha: head,
					external_id: evidence,
					status: "completed",
					conclusion,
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
