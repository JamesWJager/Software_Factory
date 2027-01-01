import { z } from "zod";
import type { GitHubClient } from "./client.js";

const pageSchema = z.object({
	total_count: z.number().int().nonnegative(),
	variables: z.array(z.object({ name: z.string(), value: z.string() })),
});
/** GitHub gives no more than this at once. */
const perPage = 30;

/**
 * The value of a variable of the repository itself, or nothing when there is
 * none. This reads the list, because a list without the name proves that there
 * is none, and a 404 for the name alone could also come from a fault.
 */
export async function readVariable(
	client: GitHubClient,
	name: string,
): Promise<string | undefined> {
	let seen = 0;
	for (let page = 1; ; page++) {
		const { total_count: total, variables } = await client.get(
			`/actions/variables?per_page=${perPage}&page=${page}`,
			pageSchema,
		);
		const found = variables.find((variable) => variable.name === name);
		if (found) return found.value;
		seen += variables.length;
		if (seen >= total) return undefined;
		if (!variables.length)
			throw Error("GitHub did not list every variable of the repository");
	}
}
