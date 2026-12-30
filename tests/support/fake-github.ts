import type {
	GitHubRequest,
	GitHubResponse,
	Transport,
} from "../../adapters/github/src/http.js";

type User = { login: string; type: "User" | "Bot" };
type Issue = {
	id: number;
	number: number;
	title: string;
	body: string | null;
	state: "open" | "closed";
	state_reason: "completed" | "not_planned" | "reopened" | null;
	user: User;
	labels: { name: string }[];
	repository_url: string;
	pull_request?: object;
};
type Comment = { id: number; body: string; user: User };
type Handler = (match: string[], request: GitHubRequest) => unknown;

const notFound = { status: 404, body: { message: "Not Found" } };
export const app: User = { login: "factory-engineering[bot]", type: "Bot" };

/**
 * An in-memory GitHub for one repository. Shapes and status codes follow real
 * answers from api.github.com. Unknown routes fail, so an adapter cannot rely
 * on behavior nobody checked.
 */
export class FakeGitHub {
	readonly repository = "acme/shop";
	readonly requests: GitHubRequest[] = [];
	readonly issues = new Map<number, Issue>();
	readonly comments = new Map<number, Comment[]>();
	readonly timeline = new Map<number, object[]>();
	readonly blockers = new Map<number, number[]>();
	/** Issues of other repositories that block a ticket here. */
	readonly blockersElsewhere = new Map<number, Issue[]>();
	readonly permissions = new Map<string, string>([["owner", "admin"]]);
	/** Organizations can name roles of their own, based on a standard one. */
	readonly customRoles = new Map<string, string>();
	/** Answers to give before the real ones, by the order they are asked for. */
	readonly failures: ((
		request: GitHubRequest,
	) => GitHubResponse | Error | undefined)[] = [];
	pageSize = 100;
	#nextId = 1000;
	readonly #routes: [string, RegExp, Handler][] = [];

	constructor() {
		this.#routeIssues();
	}

	/** Requests that could have changed something. */
	get writes() {
		return this.requests.filter((request) => request.method !== "GET");
	}

	protected route(method: string, pattern: string, handler: Handler) {
		const source = pattern.replace(/:[a-z]+/g, "([^/?]+)");
		this.#routes.push([
			method,
			new RegExp(`^/repos/${this.repository}${source}$`),
			handler,
		]);
	}
	protected id() {
		return this.#nextId++;
	}

	readonly transport: Transport = async (request) => {
		this.requests.push(structuredClone({ ...request, token: undefined }));
		const failure = this.failures.shift()?.(request);
		if (failure instanceof Error) throw failure;
		if (failure) return failure;
		const [path = "", query = ""] = request.path.split("?");
		for (const [method, pattern, handler] of this.#routes) {
			const match = pattern.exec(path);
			if (method !== request.method || !match) continue;
			const values = match.slice(1).map(decodeURIComponent);
			const result = handler(values, request) as {
				status?: number;
				body?: unknown;
			};
			const status = result.status ?? 200;
			const body = structuredClone(result.body);
			if (!Array.isArray(body) || status >= 300)
				return { status, headers: {}, body };
			return this.#page(body, path, new URLSearchParams(query));
		}
		throw Error(`Unexpected request: ${request.method} ${request.path}`);
	};

	#page(items: unknown[], path: string, query: URLSearchParams) {
		const size = Math.min(Number(query.get("per_page") ?? 30), this.pageSize);
		const page = Number(query.get("page") ?? 1);
		const more = items.length > page * size;
		query.set("page", String(page + 1));
		const byId = path.replace(`/repos/${this.repository}`, "/repositories/42");
		const next = `<https://api.github.com${byId}?${query}>; rel="next"`;
		return {
			status: 200,
			headers: more ? { link: next } : {},
			body: items.slice((page - 1) * size, page * size),
		} as GitHubResponse;
	}

	addIssue(number: number, over: Partial<Issue> = {}) {
		const issue = this.issueLike(number, over);
		this.issues.set(number, issue);
		return issue;
	}
	issueLike(number: number, over: Partial<Issue> = {}): Issue {
		return {
			id: 5000 + number,
			number,
			title: `Ticket ${number}`,
			body: "## Acceptance criteria\n- [ ] It works",
			state: "open",
			state_reason: null,
			user: { login: "reporter", type: "User" },
			labels: [],
			repository_url: `https://api.github.com/repos/${this.repository}`,
			...over,
		};
	}
	/**
	 * Adds or removes a label the way a person would, leaving a trace. `viaApp`
	 * is an App that acted with that person's token.
	 */
	label(
		number: number,
		name: string,
		by: string | User,
		event = "labeled",
		viaApp?: string,
	) {
		const issue = this.issues.get(number);
		if (!issue) throw Error(`No issue ${number}`);
		issue.labels = issue.labels.filter((label) => label.name !== name);
		if (event === "labeled") issue.labels.push({ name });
		const actor = typeof by === "string" ? { login: by, type: "User" } : by;
		this.timeline.set(number, [
			...(this.timeline.get(number) ?? []),
			{
				event,
				actor,
				label: { name },
				performed_via_github_app: viaApp ? { slug: viaApp } : null,
			},
		]);
	}

	#routeIssues() {
		const issue = (number: string | undefined) =>
			this.issues.get(Number(number));
		this.route("GET", "/issues/:n", ([n]) => {
			const body = issue(n);
			return body ? { body } : notFound;
		});
		this.route("PATCH", "/issues/:n", ([n], { body }) => {
			const found = issue(n);
			if (!found) return notFound;
			const { state, state_reason, ...rest } = body as Partial<Issue>;
			Object.assign(found, rest);
			// GitHub ignores the reason unless the state changes with it.
			if (state && state !== found.state)
				Object.assign(found, { state, state_reason: state_reason ?? null });
			return { body: found };
		});
		this.route("POST", "/issues/:n/labels", ([n], { body }) => {
			const found = issue(n);
			if (!found) return notFound;
			for (const name of (body as { labels: string[] }).labels)
				if (!found.labels.some((label) => label.name === name))
					this.label(found.number, name, app);
			return { body: found.labels };
		});
		this.route("DELETE", "/issues/:n/labels/:name", ([n, name = ""]) => {
			const found = issue(n);
			if (!found?.labels.some((label) => label.name === name))
				return { status: 404, body: { message: "Label does not exist" } };
			this.label(found.number, name, app, "unlabeled");
			return { body: found.labels };
		});
		this.route("GET", "/issues/:n/comments", ([n]) => ({
			body: this.comments.get(Number(n)) ?? [],
		}));
		this.route("POST", "/issues/:n/comments", ([n], { body }) => {
			const comment = {
				id: this.id(),
				body: (body as { body: string }).body,
				user: app,
			};
			const existing = this.comments.get(Number(n)) ?? [];
			this.comments.set(Number(n), [...existing, comment]);
			return { status: 201, body: comment };
		});
		this.route("GET", "/issues/:n/timeline", ([n]) => ({
			body: this.timeline.get(Number(n)) ?? [],
		}));
		this.route("GET", "/issues/:n/dependencies/blocked_by", ([n]) => ({
			body: [
				...(this.blockersElsewhere.get(Number(n)) ?? []),
				...(this.blockers.get(Number(n)) ?? []).flatMap(
					(number) => this.issues.get(number) ?? [],
				),
			],
		}));
		this.route("POST", "/issues/:n/dependencies/blocked_by", ([n], request) => {
			const { issue_id } = request.body as { issue_id: number };
			const blocker = [...this.issues.values()].find((i) => i.id === issue_id);
			if (!blocker) return notFound;
			const existing = this.blockers.get(Number(n)) ?? [];
			if (existing.includes(blocker.number))
				return {
					status: 422,
					body: { message: "Validation Failed: already exists" },
				};
			this.blockers.set(Number(n), [...existing, blocker.number]);
			return { status: 201, body: blocker };
		});
		this.route("GET", "/collaborators/:user/permission", ([login = ""]) => {
			const permission = this.permissions.get(login) ?? "read";
			return {
				body: {
					// This field only knows the three oldest roles.
					permission:
						{ maintain: "write", triage: "read" }[permission] ?? permission,
					role_name: this.customRoles.get(login) ?? permission,
					user: { login, type: "User" },
				},
			};
		});
	}
}
