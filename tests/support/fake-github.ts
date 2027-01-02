import type {
	GitHubRequest,
	GitHubResponse,
	Transport,
} from "../../adapters/github/src/http.js";

import { blobSha, type Files, gitObject, treeSha } from "./git-objects.js";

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
type Commit = { sha: string; tree: string; parents: string[]; message: string };
type Pull = {
	number: number;
	title: string;
	body: string;
	state: "open" | "closed";
	merged: boolean;
	merge_commit_sha: string | null;
	head: {
		ref: string;
		sha: string | undefined;
		repo?: { full_name: string };
	};
	base: { ref: string };
	user: User;
	labels?: { name: string }[];
};
type CheckRun = {
	id: number;
	name: string;
	head_sha: string;
	external_id: string;
	status: string;
	conclusion: string | null;
	completed_at: string;
	output: object;
	app: { id: number };
};
/** One result of the project's own checks. */
type ProjectRun = {
	id?: number;
	name: string;
	status?: string;
	conclusion?: string | null;
	output?: object;
	app?: { id: number; slug: string };
};
type Environment = {
	/** Nothing when any branch may use it. */
	branches: string[] | null;
	secrets: string[];
	reviewers?: string[];
};
type Ruleset = {
	id: number;
	name: string;
	target: string;
	enforcement: string;
	conditions: object;
	rules: object[];
	/** What GitHub says about whoever asks. */
	current_user_can_bypass?: string;
};
type RefUpdates = {
	repositoryId: string;
	refUpdates: {
		name: string;
		beforeOid: string;
		afterOid: string;
		force: boolean;
	}[];
};
type Handler = (match: string[], request: GitHubRequest) => unknown;

/** Every change leaves its time, as on GitHub. */
class Variables extends Map<
	string,
	{ name: string; value: string; updated_at: string }
> {
	put(name: string, value: string) {
		this.set(name, { name, value, updated_at: new Date().toISOString() });
	}
}

const notFound = { status: 404, body: { message: "Not Found" } };
export const app: User = { login: "factory-engineering[bot]", type: "Bot" };
export const reviewApp: User = { login: "factory-review[bot]", type: "Bot" };

class LoggedRefs extends Map<string, string> {
	// The field of a class does not exist yet while its parent is made.
	readonly #log: (ref: string, before: string, after: string) => void;
	constructor(log: (ref: string, before: string, after: string) => void) {
		super();
		this.#log = log;
	}
	override set(ref: string, after: string) {
		const before = this.get(ref) ?? "0".repeat(40);
		if (before !== after) this.#log(ref, before, after);
		return super.set(ref, after);
	}
}

/**
 * An in-memory GitHub for one repository. Shapes and status codes follow real
 * answers from api.github.com. Unknown routes fail, so an adapter cannot rely
 * on behavior nobody checked.
 */
export class FakeGitHub {
	readonly repository = "acme/shop";
	readonly repositoryId = "R_shop";
	readonly requests: GitHubRequest[] = [];
	readonly issues = new Map<number, Issue>();
	readonly comments = new Map<number, Comment[]>();
	readonly timeline = new Map<number, object[]>();
	readonly blockers = new Map<number, number[]>();
	/** Issues of other repositories that block a ticket here. */
	readonly blockersElsewhere = new Map<number, Issue[]>();
	/** The project's checks on a commit. By default there is one, and it passes. */
	checksOf = (_sha: string): ProjectRun[] => [{ name: "ci" }];
	readonly statuses: { context: string; state: string }[] = [];
	/** What the project's checks point at, by the id of the check. */
	readonly annotations = new Map<number, object[]>();
	readonly permissions = new Map<string, string>([["owner", "admin"]]);
	/** Who opens and labels issues and pull requests here. */
	actor: User = app;
	/** The App that acts for a person. */
	writesVia: { id: number; slug: string } | undefined;
	/** Organizations can name roles of their own, based on a standard one. */
	readonly customRoles = new Map<string, string>();
	/** Answers to give before the real ones, by the order they are asked for. */
	readonly failures: ((
		request: GitHubRequest,
	) => GitHubResponse | Error | undefined)[] = [];
	readonly blobs = new Map<string, Buffer>();
	readonly trees = new Map<string, Files>();
	readonly commits = new Map<string, Commit>();
	/** Commits made here, the way Git stores them. */
	readonly rawCommits = new Map<string, string>();
	/** Every time a reference moved, newest first, as GitHub's log shows it. */
	readonly moves: {
		ref: string;
		before: string;
		after: string;
		timestamp: string;
	}[] = [];
	/** Full reference names, such as `refs/heads/main`, to commits. */
	readonly refs = new LoggedRefs((ref, before, after) =>
		this.moves.unshift({ ref, before, after, timestamp: this.#second() }),
	);
	readonly labels: {
		name: string;
		color: string;
		description: string | null;
	}[] = [];
	readonly environments = new Map<string, Environment>();
	readonly rulesets: Ruleset[] = [];
	/** Whether changing a ruleset leaves alone what the request does not name. */
	keepsRules = true;
	/** Rules for the default branch that come from above the repository. */
	branchRules: {
		type: string;
		ruleset_source_type: string;
		parameters?: object;
	}[] = [];
	readonly workflows: { path: string; state: string }[] = [];
	actionsEnabled = true;
	/** Whether the repository's settings let a pull request be merged that way. */
	allowsMergeCommits = true;
	/** How often GitHub still does not know whether a pull request conflicts. */
	mergeableAfter = 0;
	/** The variables on the repository's own page. */
	readonly variables = new Variables();
	/** What the organization shares with the repository. */
	readonly organizationVariables = new Variables();
	/** The clock on GitHub's side. */
	now = new Date("2027-03-10T12:00:00Z");
	readonly pulls = new Map<number, Pull>();
	readonly checkRuns: CheckRun[] = [];
	/** Reviews by pull request. */
	readonly reviews = new Map<
		number,
		{
			body: string;
			commit_id: string;
			event: string;
			state?: string;
			submitted_at?: string;
			user: User;
		}[]
	>();
	/** When somebody closed a pull request. */
	readonly closedAt = new Map<number, string>();
	/** When each commit was pushed, as the check suites of GitHub show it. */
	readonly pushedAt = new Map<string, string>();
	/** Commits whose workflows wait until a person lets them run. */
	readonly heldBack = new Set<string>();
	/** Further check suites, on every commit. */
	readonly suites: { conclusion: string; app: { id: number } }[] = [];
	/** Messages that would start a workflow, in order. */
	readonly dispatches: { event_type: string; client_payload: object }[] = [];
	pageSize = 100;
	#nextId = 1000;
	readonly #routes: [string, RegExp, Handler][] = [];

	constructor() {
		this.#routeIssues();
		this.#routeGit();
		this.#routePulls();
		this.#routeChecks();
		this.#routeSettings();
	}

	/** Requests that could have changed something. */
	get writes() {
		return this.requests.filter((request) => request.method !== "GET");
	}

	protected route(method: string, pattern: string, handler: Handler) {
		const source = pattern.replace(/:[a-z]+/g, "([^/?]+)").replace("*", "(.+)");
		this.#routes.push([
			method,
			new RegExp(`^/repos/${this.repository}${source}$`),
			handler,
		]);
	}
	protected id() {
		return this.#nextId++;
	}
	/** GitHub gives most times without parts of a second. */
	#second() {
		return this.now.toISOString().replace(/\.\d+Z$/, "Z");
	}

	/** What was written there, apart from the cost, which changes in place. */
	said(number: number) {
		return (this.comments.get(number) ?? [])
			.map(({ body }) => body ?? "")
			.filter((body) => !body.startsWith("<!-- factory:cost -->"));
	}

	/** A comment by its ID, and the issue or pull request it is on. */
	comment(id: number) {
		for (const [on, comments] of this.comments)
			for (const comment of comments)
				if (comment.id === id) return { on, comment };
		return undefined;
	}

	/** Everything but the GraphQL API is below the repository. */
	#at(path: string) {
		return path === "/graphql" ? path : `/repos/${this.repository}${path}`;
	}

	/** Carries out the next matching request, but the answer never arrives. */
	loseAnswerTo(method: string, path: string) {
		this.#lost = { method, path: this.#at(path) };
	}
	/** Breaks the connection before the next matching request arrives. */
	breakNext(method: string, path: string) {
		this.#broken = { method, path: this.#at(path) };
	}
	/** Gives this answer to every matching request, as a plan without it would. */
	refuse(method: string, path: string, answer: () => GitHubResponse) {
		this.#refused.set(`${method} ${this.#at(path)}`, answer);
	}
	readonly #refused = new Map<string, () => GitHubResponse>();

	/** Lets something else happen just before the next matching request. */
	beforeNext(method: string, path: string, action: () => Promise<void>) {
		this.#before = {
			method,
			path: this.#at(path),
			action,
		};
	}
	#before:
		| { method: string; path: string; action: () => Promise<void> }
		| undefined;
	#broken: { method: string; path: string } | undefined;
	#lost: { method: string; path: string } | undefined;

	readonly transport: Transport = async (request) => {
		const before = this.#before;
		if (request.method === before?.method && request.path === before.path) {
			this.#before = undefined;
			await before.action();
		}
		const { method: brokenMethod, path: brokenPath } = this.#broken ?? {};
		if (request.method === brokenMethod && request.path === brokenPath) {
			this.#broken = undefined;
			throw Error("socket hang up");
		}
		const response = await this.#answer(request);
		const { method, path } = this.#lost ?? {};
		if (request.method !== method || request.path !== path) return response;
		this.#lost = undefined;
		throw Error("socket hang up");
	};

	async #answer(request: GitHubRequest): Promise<GitHubResponse> {
		this.requests.push(structuredClone({ ...request, token: undefined }));
		const failure = this.failures.shift()?.(request);
		if (failure instanceof Error) throw failure;
		if (failure) return failure;
		const [path = "", query = ""] = request.path.split("?");
		const refusal = this.#refused.get(`${request.method} ${path}`);
		if (refusal) return refusal();
		for (const [method, pattern, handler] of this.#routes) {
			const match = pattern.exec(path);
			if (method !== request.method || !match) continue;
			const values = match.slice(1).map(decodeURIComponent);
			const result = handler(values, request) as {
				status?: number;
				body?: unknown;
				/** Some lists come inside an object, under this name. */
				list?: string;
				/** The most items on a page, where GitHub gives fewer than usual. */
				most?: number;
			};
			const status = result.status ?? 200;
			const body = structuredClone(result.body);
			if (!Array.isArray(body) || status >= 300)
				return { status, headers: {}, body };
			const asked = new URLSearchParams(query);
			const page = this.#page(body, path, asked, result.most);
			if (result.list)
				page.body = { total_count: body.length, [result.list]: page.body };
			return page;
		}
		throw Error(`Unexpected request: ${request.method} ${request.path}`);
	}

	#page(
		items: unknown[],
		path: string,
		query: URLSearchParams,
		most = this.pageSize,
	) {
		const size = Math.min(Number(query.get("per_page") ?? 30), most);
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
		viaApp?: { id: number; slug: string },
	) {
		const issue = this.issues.get(number) ?? this.pulls.get(number);
		if (!issue) throw Error(`No issue ${number}`);
		const others = issue.labels?.filter((label) => label.name !== name) ?? [];
		issue.labels = [...others, ...(event === "labeled" ? [{ name }] : [])];
		const actor = typeof by === "string" ? { login: by, type: "User" } : by;
		this.timeline.set(number, [
			...(this.timeline.get(number) ?? []),
			{
				id: this.id(),
				event,
				created_at: this.now.toISOString(),
				actor,
				label: { name },
				performed_via_github_app: viaApp ?? null,
			},
		]);
	}

	/** Closes an issue the way a person would, or a commit of theirs. */
	close(number: number, by: string, commit: string | null = null) {
		const issue = this.issues.get(number);
		if (!issue) throw Error(`No issue ${number}`);
		Object.assign(issue, { state: "closed", state_reason: "completed" });
		this.timeline.set(number, [
			...(this.timeline.get(number) ?? []),
			{
				id: this.id(),
				event: "closed",
				created_at: this.now.toISOString(),
				actor: { login: by, type: "User" },
				commit_id: commit,
				performed_via_github_app: null,
			},
		]);
	}
	/** A pull request names an issue, and was merged at that moment. */
	mention(number: number, mergedAt: string) {
		this.timeline.set(number, [
			{
				event: "cross-referenced",
				source: { issue: { pull_request: { merged_at: mergedAt } } },
			},
			...(this.timeline.get(number) ?? []),
		]);
	}
	/** What the factory wrote down in one of its files. */
	recorded(path: string) {
		const commit = this.commits.get(this.refs.get("refs/factory/state") ?? "");
		const blob = this.trees.get(commit?.tree ?? "")?.get(path);
		return JSON.parse(this.blobs.get(blob?.sha ?? "")?.toString() ?? "null");
	}

	/** Puts something into one of the factory's files. */
	record(path: string, content: object) {
		const last = this.refs.get("refs/factory/state") ?? "";
		const files = new Map(
			this.trees.get(this.commits.get(last)?.tree ?? "") ?? [],
		);
		files.set(path, {
			mode: "100644",
			sha: this.addBlob(JSON.stringify(content)),
		});
		const { sha } = this.addCommit(this.addTree(files), [last], "Record");
		this.refs.set("refs/factory/state", sha);
	}

	#routeIssues() {
		const issue = (number: string | undefined) =>
			this.issues.get(Number(number));
		this.route("GET", "/issues", (_, { path }) => {
			const query = new URLSearchParams(path.split("?")[1]);
			const label = query.get("labels");
			const state = query.get("state");
			if (!state) throw Error("Unexpected issue list");
			return {
				body: [...this.issues.values()].filter(
					(found) =>
						found.state === state &&
						(!label || found.labels.some(({ name }) => name === label)),
				),
			};
		});
		this.route("POST", "/issues", (_, { body }) => {
			const { labels = [], ...rest } = body as {
				title: string;
				body: string;
				labels?: string[];
			};
			const number = this.id();
			this.addIssue(number, {
				...rest,
				user: this.actor,
				labels: labels.map((name) => ({ name })),
			});
			return { status: 201, body: issue(String(number)) };
		});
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
			const found = issue(n) ?? this.pulls.get(Number(n));
			if (!found) return notFound;
			for (const name of (body as { labels: string[] }).labels)
				if (!found.labels?.some((label) => label.name === name))
					this.label(found.number, name, this.actor, "labeled", this.writesVia);
			return { body: found.labels };
		});
		this.route("DELETE", "/issues/:n/labels/:name", ([n, name = ""]) => {
			const found = issue(n) ?? this.pulls.get(Number(n));
			if (!found?.labels?.some((label) => label.name === name))
				return { status: 404, body: { message: "Label does not exist" } };
			this.label(found.number, name, this.actor, "unlabeled", this.writesVia);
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
		this.route("PATCH", "/issues/comments/:id", ([id], { body }) => {
			const found = this.comment(Number(id));
			return found
				? { body: Object.assign(found.comment, body) }
				: { status: 404, body: { message: "Not Found" } };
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

	addBlob(content: Buffer | string) {
		const buffer = Buffer.from(content);
		const sha = blobSha(buffer);
		this.blobs.set(sha, buffer);
		return sha;
	}
	addTree(files: Files) {
		const sha = treeSha(files);
		this.trees.set(sha, files);
		return sha;
	}
	addCommit(tree: string, parents: string[], message: string) {
		// Commits carry their time, so two of them are never the same.
		const person = `Somebody <somebody@localhost> ${this.id()} +0000`;
		const text = `tree ${tree}\n${parents.map((p) => `parent ${p}\n`).join("")}author ${person}\ncommitter ${person}\n\n${message}`;
		const sha = gitObject("commit", Buffer.from(text));
		this.rawCommits.set(sha, text);
		const commit = { sha, tree, parents, message };
		this.commits.set(sha, commit);
		this.pushedAt.set(sha, this.now.toISOString());
		return commit;
	}
	/** Somebody decides about a commit of a pull request, a minute later. */
	review(
		pullRequest: number,
		state: string,
		commit: string,
		user: User = { login: "owner", type: "User" },
	) {
		this.now = new Date(this.now.getTime() + 60_000);
		this.reviews.set(pullRequest, [
			...(this.reviews.get(pullRequest) ?? []),
			{
				state,
				commit_id: commit,
				submitted_at: this.now.toISOString(),
				body: "",
				event: "",
				user,
			},
		]);
	}
	isAncestor(ancestor: string, descendant: string): boolean {
		return (
			ancestor === descendant ||
			(this.commits.get(descendant)?.parents ?? []).some((parent) =>
				this.isAncestor(ancestor, parent),
			)
		);
	}

	/**
	 * Moves references the way `updateRefs` documents it. There is no route for
	 * moving one with the REST API, whose check two writers can pass at once.
	 */
	#updateRefs({ body }: GitHubRequest) {
		const { input } = (body as { variables: { input: RefUpdates } }).variables;
		const refused = (message: string) => ({
			body: { data: { updateRefs: null }, errors: [{ message }] },
		});
		if (input.repositoryId !== this.repositoryId)
			return refused("Could not resolve to a node");
		for (const { name, beforeOid, afterOid, force } of input.refUpdates) {
			const current = this.refs.get(name) ?? "0".repeat(40);
			if (current !== beforeOid)
				return refused(`Expected ${name} at ${beforeOid}, not ${current}`);
			if (!this.commits.has(afterOid)) return refused("Object does not exist");
			if (this.refs.has(name) && !force && !this.isAncestor(current, afterOid))
				return refused("Update is not a fast forward");
		}
		for (const { name, afterOid } of input.refUpdates)
			this.refs.set(name, afterOid);
		return { body: { data: { updateRefs: { clientMutationId: null } } } };
	}

	#routeGit() {
		this.#routes.push([
			"POST",
			/^\/graphql$/,
			(_, request) => this.#updateRefs(request),
		]);
		const invalid = (message: string) => ({ status: 422, body: { message } });
		const describe = (ref: string, sha: string) => ({
			ref,
			object: { type: "commit", sha },
		});
		const describeCommit = ({ tree, parents, ...commit }: Commit) => ({
			...commit,
			tree: { sha: tree },
			parents: parents.map((sha) => ({ sha })),
		});
		this.route("GET", "/git/ref/*", ([name]) => {
			const sha = this.refs.get(`refs/${name}`);
			return sha ? { body: describe(`refs/${name}`, sha) } : notFound;
		});
		this.route("POST", "/git/trees", (_, { body }) => {
			const { base_tree, tree } = body as {
				base_tree?: string;
				tree: {
					path: string;
					mode: string;
					sha?: string | null;
					content?: string;
				}[];
			};
			const base = base_tree ? this.trees.get(base_tree) : new Map();
			if (!base) return notFound;
			const files: Files = new Map(base);
			for (const { path, mode, sha, content } of tree)
				if (sha === null) {
					if (!files.delete(path)) return invalid("GitRPC::BadObjectState");
				} else
					files.set(path, { mode, sha: sha ?? this.addBlob(content ?? "") });
			return { status: 201, body: { sha: this.addTree(files) } };
		});
		this.route("POST", "/git/commits", (_, { body }) => {
			const { tree, parents, message } = body as Commit;
			if (!this.trees.has(tree)) return invalid("Tree SHA does not exist");
			const commit = this.addCommit(tree, parents, message);
			return { status: 201, body: describeCommit(commit) };
		});
		this.route("GET", "/git/commits/:sha", ([sha = ""]) => {
			const commit = this.commits.get(sha);
			return commit ? { body: describeCommit(commit) } : notFound;
		});
		this.route("POST", "/git/blobs", (_, { body }) => {
			const { content, encoding } = body as Record<string, string>;
			if (encoding !== "base64") throw Error("Unexpected encoding");
			const sha = this.addBlob(Buffer.from(content ?? "", "base64"));
			return { status: 201, body: { sha } };
		});
		this.route("GET", "/git/trees/:sha", ([sha = ""], { path }) => {
			const files = this.trees.get(sha);
			if (!files) return notFound;
			if (!path.endsWith("?recursive=1"))
				throw Error("Unexpected tree request");
			const tree = [...files].map(([path, entry]) => ({
				path,
				type: "blob",
				...entry,
			}));
			return { body: { sha, tree, truncated: false } };
		});
		this.route("GET", "/git/blobs/:sha", ([sha = ""]) => {
			const content = this.blobs.get(sha);
			return content
				? {
						body: {
							sha,
							encoding: "base64",
							// GitHub breaks the text into lines.
							content: content.toString("base64").replace(/.{60}/g, "$&\n"),
						},
					}
				: notFound;
		});
	}

	/** The latest commit of a branch, or nothing when it is gone. */
	branch(name: string) {
		return this.refs.get(`refs/heads/${name}`);
	}
	#routePulls() {
		const invalid = (message: string) => ({ status: 422, body: { message } });
		// The last commit stays known after somebody deletes the branch.
		const describe = (pull: Pull) => {
			if (pull.state === "open")
				pull.head.sha = this.branch(pull.head.ref) ?? pull.head.sha;
			return pull;
		};
		// Lists leave out whether a pull request was merged.
		const inList = (pull: Pull) => {
			const { merged, ...rest } = describe(pull);
			return { ...rest, merged_at: merged ? "2027-03-10T12:00:00Z" : null };
		};
		this.route("GET", "/pulls", (_, { path }) => {
			const query = new URLSearchParams(path.split("?")[1]);
			if (query.get("state") === "open" && !query.has("head"))
				return {
					body: [...this.pulls.values()]
						.filter((pull) => pull.state === "open")
						.reverse()
						.map((pull) => ({ labels: [], ...inList(pull) }))
						.map((pull) => ({
							...pull,
							head: { repo: { full_name: this.repository }, ...pull.head },
						})),
				};
			if (query.get("state") === "closed" && !query.has("head"))
				return {
					body: [...this.pulls.values()]
						.filter((pull) => pull.state === "closed")
						.map((pull) => ({
							labels: [],
							updated_at:
								this.closedAt.get(pull.number) ?? "2000-01-01T00:00:00Z",
							...inList(pull),
							head: { repo: { full_name: this.repository }, ...pull.head },
						})),
				};
			const [owner, branch] = (query.get("head") ?? "").split(":");
			if (owner !== "acme" || query.get("state") !== "all")
				throw Error("Unexpected pull request list");
			return {
				body: [...this.pulls.values()]
					.filter((pull) => pull.head.ref === branch)
					.reverse()
					.map(inList),
			};
		});
		this.route("GET", "/pulls/:n", ([n]) => {
			const pull = this.pulls.get(Number(n));
			if (!pull) return notFound;
			const { head, ...rest } = describe(pull);
			const repo = { full_name: this.repository };
			// GitHub works this out in the background, and says `null` until then.
			const target = this.branch(pull.base.ref);
			const isKnown =
				pull.state === "open" && target && this.mergeableAfter-- <= 0;
			const mergeable = isKnown
				? combine(target, head.sha ?? "") !== undefined
				: null;
			return { body: { ...rest, mergeable, head: { repo, ...head } } };
		});
		this.route("GET", "/activity", (_, { path }) => {
			const query = new URLSearchParams(path.split("?")[1]);
			return {
				body: this.moves.filter(
					({ ref, timestamp }) =>
						(query.get("ref") ?? ref) === ref &&
						(query.get("time_period") !== "day" ||
							Date.parse(timestamp) > Date.now() - 86_400_000),
				),
			};
		});
		this.route("GET", "/pulls/:n/reviews", ([n]) => ({
			body: this.reviews.get(Number(n)) ?? [],
		}));
		this.route("POST", "/pulls/:n/reviews", ([n], { body }) => {
			const review = body as { body: string; commit_id: string; event: string };
			if (!this.commits.has(review.commit_id)) return invalid("Not Found");
			this.reviews.set(Number(n), [
				...(this.reviews.get(Number(n)) ?? []),
				{ ...review, state: "COMMENTED", user: reviewApp },
			]);
			return { body: review };
		});
		const ancestors = (sha: string): string[] => [
			sha,
			...(this.commits.get(sha)?.parents ?? []).flatMap(ancestors),
		];
		/** The latest commit that both have, as Git finds it. */
		const mergeBase = (one: string, other: string) => {
			const mine = new Set(ancestors(one));
			const common = ancestors(other).filter((sha) => mine.has(sha));
			return common.find(
				(sha) =>
					!common.some(
						(later) => later !== sha && ancestors(later).includes(sha),
					),
			);
		};
		/** Merges file by file. Two changes of one file are a conflict here. */
		const combine = (ours: string, theirs: string) => {
			const common = mergeBase(ours, theirs);
			const files = (sha = "") =>
				this.trees.get(this.commits.get(sha)?.tree ?? "") ?? new Map();
			const [old, our, their] = [files(common), files(ours), files(theirs)];
			const merged: Files = new Map(our);
			for (const path of new Set([...old.keys(), ...their.keys()])) {
				const [before, here, there] = [old, our, their].map(
					(tree) => tree.get(path)?.sha,
				);
				if (there === before || there === here) continue;
				if (here !== before) return undefined;
				const file = their.get(path);
				if (file) merged.set(path, file);
				else merged.delete(path);
			}
			return merged;
		};
		this.route("POST", "/merges", (_, { body }) => {
			const input = body as Record<string, string>;
			const [ours, theirs] = [this.branch(input.base ?? ""), input.head ?? ""];
			if (!ours || !this.commits.has(theirs)) return notFound;
			if (ancestors(ours).includes(theirs)) return { status: 204 };
			const merged = combine(ours, theirs);
			if (!merged) return { status: 409, body: { message: "Merge conflict" } };
			const made = this.addCommit(
				this.addTree(merged),
				[ours, theirs],
				input.commit_message ?? "Merge",
			);
			this.refs.set(`refs/heads/${input.base}`, made.sha);
			// GitHub takes an approval along when the pull request still changes the
			// same. It then names a commit that the person never saw.
			for (const review of [...this.reviews.values()].flat())
				if (review.state === "APPROVED" && review.commit_id === ours)
					review.commit_id = made.sha;
			return { status: 201, body: made };
		});
		/** What the active rules for the default branch miss on a commit. */
		const violation = (head: string, target: string) => {
			type Required = {
				strict_required_status_checks_policy?: boolean;
				required_status_checks?: { context: string; integration_id?: number }[];
			};
			for (const { rules, enforcement, ...ruleset } of this.rulesets) {
				if (enforcement !== "active") continue;
				if (ruleset.current_user_can_bypass === "always") continue;
				for (const { parameters } of rules as { parameters?: Required }[]) {
					for (const wanted of parameters?.required_status_checks ?? []) {
						const last = this.checkRuns.findLast(
							(run) =>
								run.head_sha === head &&
								run.name === wanted.context &&
								run.app.id === wanted.integration_id,
						);
						if (last?.conclusion !== "success")
							return `Required status check "${wanted.context}" is expected.`;
					}
					if (
						parameters?.strict_required_status_checks_policy &&
						!ancestors(head).includes(target)
					)
						return "This branch must not be out-of-date before merging.";
				}
			}
			return undefined;
		};
		this.route("PUT", "/pulls/:n/merge", ([n], { body }) => {
			const pull = this.pulls.get(Number(n));
			if (!pull) return notFound;
			const input = body as Record<string, string>;
			const refused = (message: string) => ({ status: 405, body: { message } });
			const { sha: head = "" } = describe(pull).head;
			const target = this.branch(pull.base.ref) ?? "";
			if (pull.state !== "open")
				return refused("Pull Request is not mergeable");
			if (input.sha !== undefined && input.sha !== head)
				return {
					status: 409,
					body: {
						message:
							"Head branch was modified. Review and try the merge again.",
					},
				};
			if (input.merge_method !== "merge") throw Error("Unexpected method");
			if (!this.allowsMergeCommits)
				return refused("Merge commits are not allowed on this repository.");
			const broken = violation(head, target);
			if (broken)
				return refused(`Repository rule violations found\n\n${broken}`);
			const merged = combine(target, head);
			if (!merged) return refused("Pull Request is not mergeable");
			const { sha } = this.addCommit(
				this.addTree(merged),
				[target, head],
				`${input.commit_title}\n\n${input.commit_message}`,
			);
			this.refs.set(`refs/heads/${pull.base.ref}`, sha);
			Object.assign(pull, {
				state: "closed",
				merged: true,
				merge_commit_sha: sha,
				merged_by: { login: app.login },
			});
			return {
				body: {
					sha,
					merged: true,
					message: "Pull Request successfully merged",
				},
			};
		});
		this.route("GET", "/compare/:range", ([range = ""]) => {
			const [base = "", head = ""] = range.split("...");
			const from = mergeBase(head, this.branch(base) ?? base);
			const files = (sha = "") =>
				this.trees.get(this.commits.get(sha)?.tree ?? "") ?? new Map();
			const [old, now] = [files(from), files(head)];
			if (!from) return notFound;
			const lines = (sha = "") =>
				(this.blobs.get(sha)?.toString().split("\n").length ?? 1) - 1;
			return {
				body: {
					merge_base_commit: { sha: from },
					files: [...new Set([...old.keys(), ...now.keys()])]
						.filter((path) => old.get(path)?.sha !== now.get(path)?.sha)
						.map((filename) => ({
							filename,
							status: !now.has(filename)
								? "removed"
								: old.has(filename)
									? "modified"
									: "added",
							sha: now.get(filename)?.sha ?? old.get(filename)?.sha,
							additions: lines(now.get(filename)?.sha),
							deletions: lines(old.get(filename)?.sha),
						})),
				},
			};
		});
		this.route("POST", "/pulls", (_, { body }) => {
			const { title, head, base, ...rest } = body as Record<string, string>;
			if (!title || !head || !base) return invalid("Validation Failed");
			if (!this.branch(head) || !this.branch(base))
				return invalid("Validation Failed");
			if (this.branch(head) === this.branch(base))
				return invalid(`No commits between ${base} and ${head}`);
			const open = [...this.pulls.values()].some(
				(pull) => pull.head.ref === head && pull.state === "open",
			);
			if (open) return invalid("A pull request already exists for acme.");
			const pull: Pull = {
				number: this.id(),
				title,
				body: rest.body ?? "",
				state: "open",
				merged: false,
				merge_commit_sha: null,
				head: { ref: head, sha: this.branch(head) },
				base: { ref: base },
				user: this.actor,
				labels: [],
			};
			this.pulls.set(pull.number, pull);
			return { status: 201, body: describe(pull) };
		});
		this.route("PATCH", "/pulls/:n", ([n], { body }) => {
			const pull = this.pulls.get(Number(n));
			if (!pull) return notFound;
			Object.assign(pull, body);
			return { body: describe(pull) };
		});
	}

	#routeChecks() {
		this.route("GET", "/commits/:sha/check-runs", ([sha], { path }) => {
			const query = new URLSearchParams(path.split("?")[1]);
			const runs = this.checkRuns.filter(
				(run) =>
					run.head_sha === sha &&
					(query.get("check_name") ?? run.name) === run.name,
			);
			// Only the latest of each name, unless somebody asks for all.
			const latest = runs.filter(
				(run, index) =>
					!runs.slice(index + 1).some((other) => other.name === run.name),
			);
			return query.get("filter") === "all"
				? { list: "check_runs", body: runs }
				: {
						list: "check_runs",
						body: [
							...latest,
							...this.checksOf(sha ?? "")
								.filter(
									({ name }) => (query.get("check_name") ?? name) === name,
								)
								.map((run, index) => ({
									id: index + 1,
									status: "completed",
									conclusion: run.status ? null : "success",
									app: { id: 15368, slug: "github-actions" },
									...run,
								})),
						],
					};
		});
		this.route("GET", "/check-runs/:id/annotations", ([id]) => ({
			body: this.annotations.get(Number(id)) ?? [],
		}));
		this.route("GET", "/commits/:sha/check-suites", ([sha = ""]) => {
			const pushed = this.pushedAt.get(sha);
			return {
				list: "check_suites",
				body: pushed
					? [
							// An App can add its own long after the push.
							{ created_at: "2099-01-01T00:00:00Z" },
							{ created_at: null },
							...this.suites,
							{
								created_at: pushed,
								conclusion: this.heldBack.has(sha) ? "action_required" : null,
								app: { id: 15368 },
							},
						]
					: [],
			};
		});
		this.route("GET", "/commits/:sha/status", () => ({
			list: "statuses",
			body: this.statuses,
		}));
		this.route("POST", "/check-runs", (_, { body }) => {
			const run = body as CheckRun;
			if (!this.commits.has(run.head_sha))
				return {
					status: 422,
					body: { message: `No commit found for SHA: ${run.head_sha}` },
				};
			const created = { ...run, id: this.id(), app: { id: 22 } };
			this.checkRuns.push(created);
			// The first check of an App on a commit starts a suite for it.
			if (!this.pushedAt.has(run.head_sha))
				this.pushedAt.set(run.head_sha, this.now.toISOString());
			return { status: 201, body: created };
		});
	}

	#routeSettings() {
		const invalid = (message: string) => ({ status: 422, body: { message } });
		this.route("GET", "", () => ({
			body: {
				full_name: this.repository,
				node_id: this.repositoryId,
				default_branch: "main",
			},
		}));
		this.route("POST", "/dispatches", (_, { body }) => {
			this.dispatches.push(body as FakeGitHub["dispatches"][number]);
			return { status: 204 };
		});
		this.route("GET", "/labels", () => ({ body: this.labels }));
		this.route("POST", "/labels", (_, { body }) => {
			const label = body as FakeGitHub["labels"][number];
			const { name, description } = label;
			if (this.labels.some((l) => l.name.toLowerCase() === name.toLowerCase()))
				return invalid("Validation Failed");
			if ((description?.length ?? 0) > 100) return invalid("Validation Failed");
			this.labels.push(label);
			return { status: 201, body: label };
		});
		this.route("PATCH", "/labels/:name", ([name = ""], { body }) => {
			const label = this.labels.find(
				(other) => other.name.toLowerCase() === name.toLowerCase(),
			);
			if (!label) return notFound;
			return { body: Object.assign(label, body) };
		});
		// GitHub does not tell environment names apart by case.
		const nameOf = (name: string) =>
			[...this.environments.keys()].find(
				(other) => other.toLowerCase() === name.toLowerCase(),
			) ?? name;
		const environment = (name = "") => this.environments.get(nameOf(name));
		this.route("GET", "/environments", () => ({
			list: "environments",
			body: [...this.environments].map(([name, { branches }]) => ({
				name,
				deployment_branch_policy: branches && {
					protected_branches: false,
					custom_branch_policies: true,
				},
			})),
		}));
		this.route("PUT", "/environments/:name", ([name = ""], { body }) => {
			const { deployment_branch_policy: policy } = body as {
				deployment_branch_policy: object | null;
			};
			// This replaces every protection the request leaves out.
			this.environments.set(nameOf(name), {
				branches: policy ? [] : null,
				secrets: environment(name)?.secrets ?? [],
			});
			return { body: { name } };
		});
		const policies = "/environments/:name/deployment-branch-policies";
		this.route("GET", policies, ([name]) => {
			const branches = environment(name)?.branches;
			return branches
				? {
						list: "branch_policies",
						body: branches.map((name) => ({ name, type: "branch" })),
					}
				: notFound;
		});
		this.route("POST", policies, ([name], { body }) => {
			const branches = environment(name)?.branches;
			if (!branches) return notFound;
			branches.push((body as { name: string }).name);
			return { body };
		});
		this.route("GET", "/environments/:name/secrets", ([name]) => {
			const found = environment(name);
			return found
				? { list: "secrets", body: found.secrets.map((name) => ({ name })) }
				: notFound;
		});
		this.route("GET", "/rules/branches/main", () => ({
			body: [
				...this.branchRules,
				...this.rulesets
					.filter(({ enforcement }) => enforcement === "active")
					.flatMap(({ id, rules }) =>
						rules.map((rule) => ({
							ruleset_source_type: "Repository",
							ruleset_source: this.repository,
							ruleset_id: id,
							...rule,
						})),
					),
			],
		}));
		this.route("GET", "/rulesets", () => ({
			body: this.rulesets.map(({ conditions, rules, ...rest }) => rest),
		}));
		this.route("GET", "/rulesets/:id", ([id]) => {
			const body = this.rulesets.find((ruleset) => ruleset.id === Number(id));
			return body
				? { body: { current_user_can_bypass: "never", ...body } }
				: notFound;
		});
		this.route("POST", "/rulesets", (_, { body }) => {
			const ruleset = { ...(body as Ruleset), id: this.id() };
			if (this.rulesets.some(({ name }) => name === ruleset.name))
				return invalid("Validation Failed: Name must be unique");
			this.rulesets.push(ruleset);
			return { status: 201, body: ruleset };
		});
		this.route("PUT", "/rulesets/:id", ([id], { body }) => {
			const ruleset = this.rulesets.find((other) => other.id === Number(id));
			if (!ruleset) return notFound;
			if (!this.keepsRules) ruleset.rules = [];
			return {
				body: Object.assign(ruleset, body, { updated_at: this.now }),
			};
		});
		const listed = (variables: Variables) => ({
			list: "variables",
			most: 30,
			body: [...variables.values()],
		});
		this.route("GET", "/actions/variables/:name", ([name = ""]) => {
			const body = this.variables.get(name);
			return body ? { body } : notFound;
		});
		this.route("GET", "/actions/variables", () => listed(this.variables));
		this.route("POST", "/actions/variables", (_, { body }) => {
			const { name, value } = body as { name: string; value: string };
			if (this.variables.has(name))
				return { status: 409, body: { message: "Already exists" } };
			this.variables.put(name, value);
			return { status: 201, body: {} };
		});
		this.route("GET", "/actions/organization-variables", () =>
			listed(this.organizationVariables),
		);
		this.route("GET", "/actions/permissions", () => ({
			body: { enabled: this.actionsEnabled },
		}));
		this.route("GET", "/actions/workflows", () => ({
			list: "workflows",
			body: this.workflows,
		}));
	}
}
