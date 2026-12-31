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

const nothing = "0".repeat(40);
const updateRefs = `mutation ($input: UpdateRefsInput!) {
	updateRefs(input: $input) { clientMutationId }
}`;
const updatedSchema = z.object({ updateRefs: z.object({}) });

/**
 * Moves a reference from exactly `previous` to a commit made on top of it, or
 * creates it. Answers false when somebody else moved the reference first. The
 * REST API cannot name `previous`. Without force it only promises a fast
 * forward, and yet two writers in the same second have both succeeded there.
 */
export async function moveRef(
	client: GitHubClient,
	name: string,
	previous: string | undefined,
	next: string,
): Promise<boolean> {
	try {
		const update = {
			name: `refs/${name}`,
			beforeOid: previous ?? nothing,
			afterOid: next,
			force: false,
		};
		await client.mutate(
			updateRefs,
			{ repositoryId: await client.id(), refUpdates: [update] },
			updatedSchema,
		);
		return true;
	} catch (error) {
		if (!(error instanceof GitHubError)) throw error;
		// Refused, or the answer was lost. What is there now tells which, but
		// GitHub can take a moment to show what another writer did.
		for (let attempt = 1; ; attempt++) {
			const actual = await readRef(client, name);
			if (actual === next) return true;
			if (actual !== previous) return false;
			if (attempt === 4) throw error;
			await client.wait(500 * attempt);
		}
	}
}
