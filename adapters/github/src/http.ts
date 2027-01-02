import type { z } from "zod";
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
/** Splits `owner/name`, refusing anything that could change a request's path. */
export function parseRepository(repository: string) {
	const [, owner = "", name = ""] =
		/^([\w.-]+)\/([\w.-]+)$/.exec(repository) ?? [];
	if ([owner, name].some((part) => /^\.*$/.test(part)))
		throw Error(`Not a GitHub repository: ${JSON.stringify(repository)}`);
	return { owner, name };
}

/** The one way out to GitHub. Tests replace it with recorded answers. */
export type Transport = (request: GitHubRequest) => Promise<GitHubResponse>;

type Kind =
	| "unauthorized"
	| "forbidden"
	| "not-found"
	| "conflict"
	| "invalid"
	| "rate-limited"
	| "unavailable"
	| "unexpected";
const kinds: Record<number, Kind> = {
	401: "unauthorized",
	403: "forbidden",
	404: "not-found",
	409: "conflict",
	410: "not-found",
	422: "invalid",
	429: "rate-limited",
};

/** A refused or failed request, without anything secret in its message. */
export class GitHubError extends Error {
	private constructor(
		message: string,
		request: GitHubRequest,
		readonly kind: Kind,
		/** A write whose answer was lost: look before trying it again. */
		readonly mayHaveSucceeded: boolean,
		readonly retryAt?: Date,
		/** What GitHub itself said, without the request. */
		readonly answer = "",
	) {
		super(redact(message, request.token ? [request.token] : []));
		this.name = "GitHubError";
	}

	static from(response: GitHubResponse, request: GitHubRequest, now: Date) {
		const { status, body } = response;
		const detail =
			typeof body === "object" && body !== null && "message" in body
				? `: ${String(body.message)}`
				: "";
		const message = `GitHub answered ${status} to ${request.method} ${request.path}${detail}`;
		const limited = status === 429 || /secondary rate limit/i.test(detail);
		const retryAt = rateLimitEnd(response, limited, now);
		const kind = retryAt
			? "rate-limited"
			: status >= 500
				? "unavailable"
				: (kinds[status] ?? "unexpected");
		const uncertain = kind === "unavailable" && request.method !== "GET";
		const answer = redact(detail.slice(2));
		return new GitHubError(message, request, kind, uncertain, retryAt, answer);
	}

	/** The GraphQL API reports a refusal inside an answer that looks fine. */
	static refused(
		response: GitHubResponse,
		request: GitHubRequest,
		reasons: { type?: string | undefined; message: string }[],
		now: Date,
	) {
		const detail = reasons.map(({ message }) => message).join("; ");
		const message = `GitHub refused ${request.method} ${request.path}: ${detail}`;
		const limited = reasons.some(({ type }) => /^RATE_LIMIT/.test(type ?? ""));
		const retryAt = limited
			? rateLimitEnd({ ...response, status: 429 }, true, now)
			: undefined;
		return new GitHubError(
			message,
			request,
			limited
				? "rate-limited"
				: reasons.some(({ type }) => type === "FORBIDDEN")
					? "forbidden"
					: "invalid",
			false,
			retryAt,
		);
	}

	static unreachable(request: GitHubRequest, cause: unknown) {
		const reason = cause instanceof Error ? cause.message : String(cause);
		const message = `Cannot reach GitHub for ${request.method} ${request.path}: ${reason}`;
		const uncertain = request.method !== "GET";
		return new GitHubError(message, request, "unavailable", uncertain);
	}
}

/** When GitHub accepts requests again, if a rate limit refused this one. */
function rateLimitEnd(
	{ status, headers }: GitHubResponse,
	limited: boolean,
	now: Date,
) {
	if (status !== 403 && status !== 429) return undefined;
	const seconds = Number(headers["retry-after"]);
	if (seconds > 0) return new Date(now.getTime() + seconds * 1000);
	const reset = Number(headers["x-ratelimit-reset"]);
	if (headers["x-ratelimit-remaining"] === "0" && reset > 0)
		return new Date(reset * 1000);
	// GitHub asks for at least a minute when it does not say how long.
	return limited ? new Date(now.getTime() + 60_000) : undefined;
}

/** Sends one request once and refuses anything but the expected answer. */
export async function exchange<T>(
	transport: Transport,
	request: GitHubRequest,
	schema: z.ZodType<T>,
	now: Date,
): Promise<{ response: GitHubResponse; data: T }> {
	const response = await transport(request).catch((error) => {
		throw GitHubError.unreachable(request, error);
	});
	if (response.status >= 300) throw GitHubError.from(response, request, now);
	const parsed = schema.safeParse(response.body);
	if (!parsed.success)
		throw Error(`Unexpected answer from GitHub to ${request.path}`);
	return { response, data: parsed.data };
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
