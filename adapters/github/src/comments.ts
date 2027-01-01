import { z } from "zod";
import type { GitHubClient } from "./client.js";
import { inert } from "./text.js";

export const commentSchema = z.object({
	id: z.number(),
	body: z.string().nullish(),
	user: z.object({ login: z.string(), type: z.string() }).nullish(),
});

/**
 * Writes the comments of this App, which a hidden key tells apart. GitHub takes
 * comments on tickets and pull requests at one address, but the client's token
 * needs the permission for the kind it writes to.
 */
export function commenter(client: GitHubClient, self: string) {
	async function prepare(number: number, key: string, text: string) {
		if (!/^[\w.-]+$/.test(key)) throw Error("Invalid comment key");
		const marker = `<!-- factory:${key} -->`;
		const path = `/issues/${number}/comments`;
		const comments = await client.list(path, commentSchema);
		const body = `${marker}\n${inert(text)}`;
		return {
			body,
			own: comments.filter(
				(comment) =>
					comment.user?.login === self && comment.body?.startsWith(marker),
			),
			add: () => client.send("POST", path, { body }, z.unknown()),
		};
	}
	return {
		/** Comments unless this App already did so under the same key. */
		async commentOnce(number: number, key: string, text: string) {
			const { own, add } = await prepare(number, key, text);
			if (!own.length) await add();
		},

		/**
		 * Changes what this App wrote under the same key, or writes it for the first
		 * time. GitHub notifies nobody about a change.
		 */
		async commentInPlace(number: number, key: string, text: string) {
			const { own, add, body } = await prepare(number, key, text);
			if (!own.length) await add();
			// Two processes can each have written one, so none may stay behind.
			for (const { id, body: written } of own)
				if (written !== body)
					await client.send(
						"PATCH",
						`/issues/comments/${id}`,
						{ body },
						z.unknown(),
					);
		},
	};
}
