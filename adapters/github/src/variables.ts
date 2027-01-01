import { z } from "zod";
import type { GitHubClient } from "./client.js";
import { GitHubError } from "./http.js";

const variableSchema = z.object({
	name: z.string(),
	value: z.string(),
	updated_at: z.iso.datetime(),
});
const listSchema = z.object({ variables: z.array(variableSchema) });

/**
 * A variable of the repository itself, or nothing when there is none. GitHub
 * also answers 404 to somebody who may not look, so that alone proves nothing.
 * A list that it does hand out shows that the variable is really missing.
 */
export async function readVariable(client: GitHubClient, name: string) {
	const found = await client
		.get(`/actions/variables/${name}`, variableSchema)
		.catch(async (error) => {
			if (!(error instanceof GitHubError) || error.kind !== "not-found")
				throw error;
			const { variables } = await client.get("/actions/variables", listSchema);
			return variables.find((variable) => variable.name === name);
		});
	return found && { value: found.value, changedAt: new Date(found.updated_at) };
}
