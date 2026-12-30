import type { z } from "zod";
import type { Secret } from "../../../packages/secrets/src/index.js";
import {
	GitHubError,
	type GitHubRequest,
	type GitHubResponse,
	type Transport,
} from "./http.js";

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
	const attempts = 4;

	async function once(request: GitHubRequest): Promise<GitHubResponse> {
		const response = await transport(request).catch((error) => {
			throw GitHubError.unreachable(request, error);
		});
		if (response.status >= 300)
			throw GitHubError.from(response, request, now());
		return response;
	}

	async function perform(request: GitHubRequest): Promise<GitHubResponse> {
		for (let attempt = 1; ; attempt++) {
			try {
				return await once(request);
			} catch (error) {
				const temporary =
					error instanceof GitHubError && error.kind === "unavailable";
				if (request.method !== "GET" || !temporary || attempt === attempts)
					throw error;
				await wait(500 * 2 ** (attempt - 1));
			}
		}
	}

	function check<T>(schema: z.ZodType<T>, body: unknown, path: string): T {
		const parsed = schema.safeParse(body);
		if (!parsed.success)
			throw Error(`Unexpected answer from GitHub to ${path}`);
		return parsed.data;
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

	/** The next page's path, which must stay on this repository. */
	function nextPage(response: GitHubResponse) {
		const link = /<([^>]+)>;\s*rel="next"/.exec(response.headers.link ?? "");
		if (!link?.[1]) return undefined;
		const url = new URL(link[1]);
		if (
			url.origin !== "https://api.github.com" ||
			!url.pathname.toLowerCase().startsWith(`${root.toLowerCase()}/`)
		)
			throw Error("Unexpected next page from GitHub");
		return url.pathname + url.search;
	}

	return {
		repository,
		async get<T>(path: string, schema: z.ZodType<T>): Promise<T> {
			const response = await perform(request("GET", root + path));
			return check(schema, response.body, path);
		},
		/** Reads a whole list, or fails. It never returns only part of one. */
		async list<T>(path: string, item: z.ZodType<T>): Promise<T[]> {
			const items: T[] = [];
			const separator = path.includes("?") ? "&" : "?";
			let next: string | undefined = `${root}${path}${separator}per_page=100`;
			for (let page = 0; next !== undefined; page++) {
				if (page === 100) throw Error(`The list at ${path} is too long`);
				const response = await perform(request("GET", next));
				items.push(...check(item.array(), response.body, path));
				next = nextPage(response);
			}
			return items;
		},
		async send<T>(
			method: "POST" | "PATCH" | "PUT" | "DELETE",
			path: string,
			body: unknown,
			schema: z.ZodType<T>,
		): Promise<T> {
			const response = await perform(request(method, root + path, body));
			return check(schema, response.body, path);
		},
	};
}
export type GitHubClient = ReturnType<typeof createClient>;
