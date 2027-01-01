import { z } from "zod";
import type { Secret } from "../../../packages/secrets/src/index.js";
import {
	exchange,
	GitHubError,
	type GitHubRequest,
	type GitHubResponse,
	parseRepository,
	type Transport,
} from "./http.js";

const graphqlSchema = z.object({
	data: z.unknown(),
	errors: z
		.array(z.object({ type: z.string().optional(), message: z.string() }))
		.optional(),
});

/**
 * Reads and writes one repository. Reads are retried. Writes are not, because a
 * request whose answer was lost may have gone through: the caller has to look
 * at what is there before trying again.
 */
export function createClient(options: {
	transport: Transport;
	repository: string;
	token?: Secret;
	wait?: (milliseconds: number) => Promise<void>;
	now?: () => Date;
}) {
	const {
		transport,
		repository,
		token,
		now = () => new Date(),
		wait = (milliseconds) =>
			new Promise((resolve) => setTimeout(resolve, milliseconds)),
	} = options;
	const { owner } = parseRepository(repository);
	const attempts = 4;

	async function perform<T>(
		request: GitHubRequest,
		schema: z.ZodType<T>,
		isRead = request.method === "GET",
	) {
		for (let attempt = 1; ; attempt++) {
			try {
				return await exchange(transport, request, schema, now());
			} catch (error) {
				const temporary =
					error instanceof GitHubError && error.kind === "unavailable";
				if (!isRead || !temporary || attempt === attempts) throw error;
				await wait(500 * 2 ** (attempt - 1));
			}
		}
	}

	const root = `/repos/${repository}`;
	const request = (
		method: GitHubRequest["method"],
		path: string,
		body?: unknown,
	): GitHubRequest => ({
		method,
		path,
		...(token && { token }),
		...(body !== undefined && { body }),
	});

	/**
	 * The query for the next page, if there is one. GitHub's link names the
	 * repository by an id, so only its query is used and the list stays the same.
	 */
	function nextPage({ headers }: GitHubResponse) {
		const link = /<([^>]+)>;\s*rel="next"/.exec(headers.link ?? "");
		if (!link?.[1]) return undefined;
		const url = new URL(link[1]);
		if (url.origin !== "https://api.github.com")
			throw Error("Unexpected next page from GitHub");
		return url.search;
	}

	async function graphql<T>(
		query: string,
		variables: object,
		schema: z.ZodType<T>,
		isRead: boolean,
	): Promise<T> {
		const call = request("POST", "/graphql", { query, variables });
		const { response, data } = await perform(call, graphqlSchema, isRead);
		if (data.errors?.length)
			throw GitHubError.refused(response, call, data.errors, now());
		const parsed = schema.safeParse(data.data);
		if (!parsed.success)
			throw Error("Unexpected answer from GitHub to /graphql");
		return parsed.data;
	}

	let repositoryId: Promise<string> | undefined;

	return {
		/** Lets GitHub catch up. */
		wait,
		repository,
		owner,
		async get<T>(path: string, schema: z.ZodType<T>): Promise<T> {
			return (await perform(request("GET", root + path), schema)).data;
		},
		async defaultBranch() {
			const schema = z.object({ default_branch: z.string().min(1) });
			return (await perform(request("GET", root), schema)).data.default_branch;
		},
		/** What the GraphQL API calls this repository. */
		async id() {
			const schema = z.object({ node_id: z.string().min(1) });
			repositoryId ??= perform(request("GET", root), schema).then(
				({ data }) => data.node_id,
			);
			return repositoryId.catch((error) => {
				repositoryId = undefined;
				throw error;
			});
		},
		/** Does what only the GraphQL API can. It counts as a write. */
		mutate: <T>(query: string, input: unknown, schema: z.ZodType<T>) =>
			graphql(query, { input }, schema, false),
		/**
		 * Reads with the GraphQL API, which also reaches beyond this repository. The
		 * caller makes sure that the query changes nothing, because it is retried.
		 */
		query: <T>(query: string, variables: object, schema: z.ZodType<T>) =>
			graphql(query, variables, schema, true),
		/** Reads a whole list, or fails. It never returns only part of one. */
		async list<T>(
			path: string,
			item: z.ZodType<T>,
			/** The field that holds the items, for lists inside an object. */
			field?: string,
		): Promise<T[]> {
			const page = field
				? z
						.object({ [field]: item.array() })
						.transform((body) => body[field] as T[])
				: item.array();
			const items: T[] = [];
			const [address] = path.split("?");
			const separator = path.includes("?") ? "&" : "?";
			let next: string | undefined = `${root}${path}${separator}per_page=100`;
			for (let count = 0; next !== undefined; count++) {
				if (count === 100) throw Error(`The list at ${path} is too long`);
				const answer = await perform(request("GET", next), page);
				items.push(...answer.data);
				const query = nextPage(answer.response);
				next = query === undefined ? undefined : `${root}${address}${query}`;
			}
			return items;
		},
		async send<T>(
			method: "POST" | "PATCH" | "PUT" | "DELETE",
			path: string,
			body: unknown,
			schema: z.ZodType<T>,
		): Promise<T> {
			return (await perform(request(method, root + path, body), schema)).data;
		},
	};
}
export type GitHubClient = ReturnType<typeof createClient>;

/** The same access, which asks before each write whether it may still go on. */
export const askingBeforeWrites = (
	client: GitHubClient,
	mayWrite: () => Promise<unknown>,
): GitHubClient => ({
	...client,
	async mutate(query, input, schema) {
		await mayWrite();
		return client.mutate(query, input, schema);
	},
	async send(method, path, body, schema) {
		await mayWrite();
		return client.send(method, path, body, schema);
	},
});
