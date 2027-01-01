import { z } from "zod";
import type { GitHubClient } from "./client.js";

const pageSize = 100;
const maxPages = 5;
/** How many repositories of an owner are looked at, the latest changes first. */
export const searchedRepositories = pageSize * maxPages;

// A fork brings the files of somebody else, so it says nothing about the owner.
const filesQuery = `query ($owner: String!, $path: String!, $size: Int!, $after: String) {
	repositoryOwner(login: $owner) {
		repositories(first: $size, after: $after, ownerAffiliations: [OWNER], isFork: false, orderBy: { field: PUSHED_AT, direction: DESC }) {
			nodes { nameWithOwner object(expression: $path) { ... on Blob { text } } }
			pageInfo { hasNextPage endCursor }
		}
	}
}`;
const filesSchema = z.object({
	repositoryOwner: z.object({
		repositories: z.object({
			nodes: z.array(
				z
					.object({
						nameWithOwner: z.string(),
						object: z.object({ text: z.string().nullish() }).nullable(),
					})
					.nullable(),
			),
			pageInfo: z.object({
				hasNextPage: z.boolean(),
				endCursor: z.string().nullable(),
			}),
		}),
	}),
});

/**
 * Reads one file from the default branch of every repository that the owner of
 * the client's repository has and its token can see. One request reads a
 * hundred repositories.
 */
export async function filesOfOwner(client: GitHubClient, path: string) {
	const found: { repository: string; text: string }[] = [];
	let after: string | undefined;
	for (let page = 0; page < maxPages; page++) {
		const answer: z.infer<typeof filesSchema> = await client.query(
			filesQuery,
			{ owner: client.owner, path: `HEAD:${path}`, size: pageSize, after },
			filesSchema,
		);
		const { nodes, pageInfo } = answer.repositoryOwner.repositories;
		for (const node of nodes)
			if (node?.object?.text)
				found.push({ repository: node.nameWithOwner, text: node.object.text });
		if (!pageInfo.hasNextPage || !pageInfo.endCursor) break;
		after = pageInfo.endCursor;
	}
	return found;
}

const appSchema = z.object({ id: z.number(), slug: z.string() }).nullish();
const suitesSchema = z.object({
	check_suites: z.array(z.object({ app: appSchema })),
});
const commentsSchema = z.array(
	z.object({ performed_via_github_app: appSchema }),
);

/**
 * The names of the Apps that were active in the client's repository lately, by
 * ID. GitHub has no way to look up a private App's name, but shows it beside
 * what the App did. A name only helps people, so a failure leaves it out.
 */
export async function activeApps(client: GitHubClient) {
	const [suites, comments] = await Promise.all([
		client
			.get("/commits/HEAD/check-suites?per_page=100", suitesSchema)
			.then(({ check_suites }) => check_suites.map(({ app }) => app))
			.catch(() => []),
		client
			.get(
				"/issues/comments?sort=created&direction=desc&per_page=100",
				commentsSchema,
			)
			.then((list) => list.map((comment) => comment.performed_via_github_app))
			.catch(() => []),
	]);
	return new Map(
		[...suites, ...comments].flatMap((app) =>
			app ? [[app.id, app.slug]] : [],
		),
	);
}
