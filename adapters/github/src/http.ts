import type { Secret } from "../../../packages/secrets/src/index.js";
import { redact } from "../../../packages/secrets/src/index.js";

export type GitHubRequest = {
	method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
	/** Path and query below the API's address, starting with a slash. */
	path: string;
	token?: Secret;
	body?: unknown;
};
export type GitHubResponse = {
	status: number;
	headers: Record<string, string>;
	body: unknown;
};
/** The one way out to GitHub. Tests replace it with recorded answers. */
export type Transport = (request: GitHubRequest) => Promise<GitHubResponse>;

/** A refused or failed request, without anything secret in its message. */
export class GitHubError extends Error {
	constructor(
		readonly status: number,
		request: GitHubRequest,
		body: unknown,
	) {
		const message =
			typeof body === "object" && body !== null && "message" in body
				? String(body.message)
				: "";
		const known = request.token ? [request.token] : [];
		super(
			redact(
				`GitHub answered ${status} to ${request.method} ${request.path}${message ? `: ${message}` : ""}`,
				known,
			),
		);
		this.name = "GitHubError";
	}
}

export const fetchTransport: Transport = async (request) => {
	// Without this, a path could complete the address of another host.
	if (!/^\/(?!\/)/.test(request.path)) throw Error("Invalid GitHub path");
	const response = await fetch(`https://api.github.com${request.path}`, {
		method: request.method,
		headers: {
			accept: "application/vnd.github+json",
			"user-agent": "software-factory",
			"x-github-api-version": "2022-11-28",
			...(request.token && {
				authorization: `Bearer ${request.token.reveal()}`,
			}),
			...(request.body !== undefined && { "content-type": "application/json" }),
		},
		...(request.body !== undefined && { body: JSON.stringify(request.body) }),
		// A redirect could carry the token to another address.
		redirect: "error",
		signal: AbortSignal.timeout(30_000),
	});
	return {
		status: response.status,
		headers: Object.fromEntries(response.headers),
		body: parseJson(await response.text()),
	};
};

/** GitHub answers some failures with a page or nothing instead of JSON. */
function parseJson(text: string): unknown {
	try {
		return JSON.parse(text);
	} catch {
		return undefined;
	}
}
