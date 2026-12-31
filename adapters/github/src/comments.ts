import { z } from "zod";
import type { GitHubClient } from "./client.js";
import { inert } from "./text.js";

export const commentSchema = z.object({
	id: z.number(),
	body: z.string().nullish(),
	user: z.object({ login: z.string(), type: z.string() }).nullish(),
});

/**
 * Comments unless this App already did so under the same key. GitHub takes
 * comments on tickets and pull requests at one address, but the client's token
 * needs the permission for the kind it writes to.
 */
export const commenter =
	(client: GitHubClient, self: string) =>
	async (number: number, key: string, text: string) => {
		if (!/^[\w.-]+$/.test(key)) throw Error("Invalid comment key");
		const marker = `<!-- factory:${key} -->`;
		const path = `/issues/${number}/comments`;
		const comments = await client.list(path, commentSchema);
		if (
			comments.some(
				({ user: author, body }) =>
					author?.login === self && body?.startsWith(marker),
			)
		)
			return;
		const body = `${marker}\n${inert(text)}`;
		await client.send("POST", path, { body }, z.unknown());
	};
