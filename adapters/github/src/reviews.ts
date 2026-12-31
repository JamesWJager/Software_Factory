import { z } from "zod";
import type { GitHubClient } from "./client.js";
import { inert } from "./text.js";

const reviewSchema = z.object({
	body: z.string().nullish(),
	user: z.object({ login: z.string() }).nullable(),
});

/**
 * Shows reviews on the pull request. They are comments and neither approve nor
 * block, because GitHub cannot tell the agents behind one App apart. Checks
 * carry the decision. `self` is the login of the review App.
 */
export function reviewPublisher(
	client: GitHubClient,
	{ self }: { self: string },
) {
	return {
		/** Adds a review of one commit, unless it is already there. */
		async publish(input: {
			pullRequest: number;
			head: string;
			/** Identifies the run that made it. */
			key: string;
			text: string;
		}) {
			const { pullRequest, head, key, text } = input;
			const marker = `<!-- factory:review-${key.replace(/[^\w.-]/g, "-")} -->`;
			const path = `/pulls/${pullRequest}/reviews`;
			const existing = await client.list(path, reviewSchema);
			if (
				existing.some(
					({ user, body }) => user?.login === self && body?.startsWith(marker),
				)
			)
				return;
			await client.send(
				"POST",
				path,
				{
					commit_id: head,
					event: "COMMENT",
					body: `${marker}\n${inert(text).slice(0, 60_000)}`,
				},
				z.unknown(),
			);
		},
	};
}
