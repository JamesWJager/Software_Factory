import { z } from "zod";
import type { GitHubClient } from "./client.js";
import { GitHubError } from "./http.js";

export const sha = z.string().regex(/^[a-f0-9]{40}$/);
export const createdSchema = z.object({ sha });
const refSchema = z.object({ object: z.object({ sha }) });

/** The commit a reference such as `heads/main` points to, if it exists. */
export async function readRef(client: GitHubClient, name: string) {
	try {
		return (await client.get(`/git/ref/${name}`, refSchema)).object.sha;
	} catch (error) {
		if (error instanceof GitHubError && error.kind === "not-found")
			return undefined;
		throw error;
	}
}

/**
 * Moves a reference to a commit made on top of `previous`, or creates it. GitHub
 * refuses a commit that does not contain the current one. Answers false when
 * somebody else moved the reference first.
 */
export async function moveRef(
	client: GitHubClient,
	name: string,
	previous: string | undefined,
	next: string,
): Promise<boolean> {
	try {
		if (previous === undefined)
			await client.send(
				"POST",
				"/git/refs",
				{ ref: `refs/${name}`, sha: next },
				z.unknown(),
			);
		else
			await client.send(
				"PATCH",
				`/git/refs/${name}`,
				{ sha: next, force: false },
				z.unknown(),
			);
		return true;
	} catch (error) {
		if (!(error instanceof GitHubError)) throw error;
		// Refused, or the answer was lost. What is there now tells which.
		const actual = await readRef(client, name);
		if (actual === next) return true;
		if (actual !== previous) return false;
		throw error;
	}
}
