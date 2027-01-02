import { execFileSync, spawnSync } from "node:child_process";
import { createPublicKey, generateKeyPairSync, verify } from "node:crypto";
import {
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { appPermissions } from "../../adapters/github/src/auth.js";
import type {
	GitHubRequest,
	GitHubResponse,
} from "../../adapters/github/src/http.js";
import { guide } from "../../apps/cli/src/guide/index.js";
import type { Machine } from "../../apps/cli/src/guide/machine.js";
import { Stopped, type Terminal } from "../../apps/cli/src/guide/terminal.js";
import {
	type TicketState,
	ticketStates,
} from "../../packages/lifecycle/src/index.js";
import type { Secret } from "../../packages/secrets/src/index.js";
import { app, FakeGitHub } from "./fake-github.js";

const keyPair = () =>
	generateKeyPairSync("rsa", {
		modulusLength: 2048,
		privateKeyEncoding: { type: "pkcs8", format: "pem" },
		publicKeyEncoding: { type: "spki", format: "pem" },
	});
export const engineeringKey = keyPair();
export const reviewKey = keyPair();
export const claudeKey = `sk-ant-api03-${"a1B2".repeat(20)}`;
export const factoryRevision = "f".repeat(40);

type App = {
	publicKey: string;
	slug: string;
	permissions: Record<string, string>;
	selection: "selected" | "all" | undefined;
};
/** What GitHub says about an App beside something it did. */
type AppRef = { id: number; slug: string };
/** Another repository of the same owner. */
type Neighbor = {
	isFork?: boolean;
	/** Whether GitHub refuses everything but the configuration. */
	isSilent?: boolean;
	/** The factory's configuration on its default branch. */
	config?: string;
	checkSuites?: AppRef[];
	/** The App behind each comment, or nothing for a person's own. */
	comments?: (AppRef | null)[];
};
/**
 * What the person answers to the question that fits. For a list, it is how the
 * option begins, or nothing for the one that Enter takes.
 */
export type Answer = [
	question: RegExp,
	answer: string | ((world: GuideWorld) => string),
];

/**
 * A person at a terminal, a project with its repository, and GitHub. Git is
 * real. Everything beyond this computer is pretended.
 */
export class GuideWorld {
	readonly github = new FakeGitHub();
	readonly apps = new Map<number, App>();
	/** The owner's other repositories, by name. The latest change comes first. */
	readonly neighbors = new Map<string, Neighbor>();
	readonly shown: string[] = [];
	readonly opened: string[] = [];
	/** What the GitHub CLI was given to save, by environment and name. */
	readonly saved = new Map<string, string>();
	readonly commands: { command: string; args: string[] }[] = [];
	readonly folder = mkdtempSync(join(tmpdir(), "factory-guide-"));
	readonly origin = join(this.folder, "origin.git");
	readonly project = join(this.folder, "project");
	/** The folder the person names as the project. */
	given = this.project;
	/** The copy of the factory that the guide runs from. */
	factoryRoot = process.cwd();
	readonly #settings = join(this.folder, "gitconfig");
	readonly runs: object[] = [];

	repository = {
		admin: true,
		owner: { login: "acme", type: "User" },
		visibility: "private",
	};
	comparison: GitHubResponse["body"] = { status: "identical", behind_by: 0 };
	/** What GitHub says instead when it does not list the owner's repositories. */
	searchAnswer:
		| (() => GitHubResponse | undefined | Promise<GitHubResponse | undefined>)
		| undefined;
	hasGh = true;
	isSignedIn = true;
	factoryChanges = "";
	/** The commits of the factory's folder, the first one first. */
	factoryCommits = [factoryRevision];
	/** What a file of the factory said in the commits before its revision. */
	readonly earlierFiles = new Map<string, string>();
	credential: Awaited<ReturnType<Machine["checkCredential"]>> = "works";
	runConclusion = "success";
	/** The log of a failed run, as the GitHub CLI shows it. */
	failureLog = "";
	/** What happens elsewhere each time the guide waits, one thing at a time. */
	readonly meanwhile: (() => void)[] = [];
	/** How the factory answers an admin's label. By default it lets it through. */
	answerLabel = (pull: number) => this.decide(pull, "success");
	/** Why GitHub does not merge, if it has a reason of its own. */
	mergeRefusal: GitHubResponse | undefined;

	constructor() {
		this.github.actor = { login: "owner", type: "User" };
		// The branches are those of the real repository.
		this.github.branch = (name) => this.#onGitHub(name);
		writeFileSync(
			this.#settings,
			`[user]\n\tname = Owner\n\temail = owner@example.com\n[init]\n\tdefaultBranch = main\n[url "${pathToFileURL(this.origin)}"]\n\tinsteadOf = https://github.com/acme/shop.git\n`,
		);
		execFileSync("git", ["init", "-q", "--bare", this.origin], {
			env: this.#environment,
		});
		mkdirSync(this.project);
		this.git("init", "-q");
		this.write("package.json", '{"dependencies":{"react":"19"}}');
		this.write(".github/workflows/ci.yml", "name: CI\non: [push]\n");
		this.git("add", "-A");
		this.git("commit", "-qm", "Start");
		this.git("remote", "add", "origin", "https://github.com/acme/shop.git");
		this.git("push", "-q", "origin", "main");
	}
	remove() {
		rmSync(this.folder, { recursive: true, force: true });
	}

	get #environment() {
		return {
			...process.env,
			GIT_CONFIG_GLOBAL: this.#settings,
			GIT_CONFIG_NOSYSTEM: "1",
			LC_ALL: "C",
		};
	}
	git(...args: string[]) {
		return execFileSync("git", args, {
			cwd: this.project,
			env: this.#environment,
			encoding: "utf8",
			stdio: ["pipe", "pipe", "pipe"],
		}).trim();
	}
	write(path: string, text: string) {
		const target = join(this.project, path);
		mkdirSync(dirname(target), { recursive: true });
		writeFileSync(target, text);
	}
	read(path: string) {
		return readFileSync(join(this.project, path), "utf8");
	}
	has(path: string) {
		return existsSync(join(this.project, path));
	}
	/** Files on the default branch of GitHub. */
	get published() {
		return this.git("ls-tree", "-r", "--name-only", "origin/main").split("\n");
	}
	/** Makes GitHub refuse pushes to the default branch, as a rule would. */
	protectMain(isProtected = true) {
		const hook = join(this.origin, "hooks/update");
		if (!isProtected) return rmSync(hook);
		writeFileSync(
			hook,
			'#!/bin/sh\n[ "$1" != refs/heads/main ] || { echo "GH013: Repository rule violations found" >&2; exit 1; }\n',
			{ mode: 0o755 },
		);
	}
	#inOrigin(...args: string[]) {
		return spawnSync("git", ["-C", this.origin, ...args], {
			env: this.#environment,
			encoding: "utf8",
		}).stdout.trim();
	}
	#onGitHub(branch: string) {
		const ref = `refs/heads/${branch}`;
		return this.#inOrigin("rev-parse", "--verify", "-q", ref) || undefined;
	}
	/** The one pull request that the guide opened. */
	get pull() {
		const [pull, ...others] = this.github.pulls.values();
		if (!pull || others.length) throw Error("Not exactly one pull request");
		return pull;
	}
	/** The review App reports the merge check on the commit of a pull request. */
	decide(
		pull: number,
		conclusion: "success" | "failure" | "action_required",
		title = "owner let this through without a factory review",
		state = conclusion === "success" ? "passed" : "failed",
	) {
		const checks = this.github.checkRuns;
		checks.push({
			id: 9000 + checks.length,
			name: "Factory / merge-eligibility",
			head_sha: this.github.pulls.get(pull)?.head.sha ?? "",
			external_id: `clearance-${pull}-1-${state}-1`,
			status: "completed",
			conclusion,
			completed_at: "2027-03-10T12:00:00Z",
			output: { title },
			app: { id: 22 },
		});
	}
	/** Somebody else adds a commit to a branch on GitHub. */
	pushElsewhere(branch: string, path = "extra.txt") {
		const copy = join(this.folder, `copy-${this.commands.length}`);
		const git = (cwd: string, ...args: string[]) =>
			execFileSync("git", args, { cwd, env: this.#environment });
		git(this.folder, "clone", "-q", "-b", branch, this.origin, copy);
		writeFileSync(join(copy, path), "theirs");
		git(copy, "add", "-A");
		git(copy, "commit", "-qm", "Theirs");
		git(copy, "push", "-q", "origin", branch);
	}
	/** Merges only what GitHub would merge. */
	#merge(number: number, body: unknown) {
		const answer = (status: number, message: string) => ({
			status,
			headers: {},
			body: status === 200 ? { merged: true, message } : { message },
		});
		const { sha, merge_method: method } = body as Record<string, string>;
		const pull = this.github.pulls.get(number);
		if (!pull) return answer(404, "Not Found");
		const head = this.github.branch(pull.head.ref);
		if (pull.state !== "open") return answer(405, "Pull Request is not open");
		if (sha !== head)
			return answer(409, "Head branch was modified. Review and try again.");
		if (this.mergeRefusal) return this.mergeRefusal;
		const isAllowed = this.methods.includes(method ?? "merge");
		if (!isAllowed) return answer(405, `${method} merges are not allowed`);
		const required = this.github.rulesets
			.filter(({ enforcement }) => enforcement === "active")
			.some(({ rules }) => JSON.stringify(rules).includes("merge-eligibility"));
		const latest = this.github.checkRuns.findLast(
			({ head_sha, app }) => head_sha === head && app.id === 22,
		);
		if (required && latest?.conclusion !== "success")
			return answer(
				405,
				'Required status check "Factory / merge-eligibility" is expected.',
			);
		this.#squash(pull.head.ref);
		Object.assign(pull, { state: "closed", merged: true });
		return answer(200, "Pull Request successfully merged");
	}
	/** Ways to merge that the repository allows. */
	methods = ["merge", "squash", "rebase"];

	/** Opens a pull request on GitHub for a branch, or changes its state. */
	propose(branch: string, state: "open" | "closed" | "merged" = "open") {
		this.github.pulls.set(1, {
			number: 1,
			title: "Files",
			body: "",
			state: state === "open" ? "open" : "closed",
			merged: state === "merged",
			merge_commit_sha: null,
			head: { ref: branch, sha: "a".repeat(40) },
			base: { ref: "main" },
			user: { login: "owner", type: "User" },
		});
	}
	/** Gives a ticket its next state, the way the factory does. */
	move(ticket: number, state: TicketState) {
		const { github } = this;
		const { labels = [] } = github.issues.get(ticket) ?? {};
		if (!labels.some(({ name }) => name === state))
			github.label(ticket, state, app);
		for (const { name } of github.issues.get(ticket)?.labels ?? [])
			if (name !== state && Object.hasOwn(ticketStates, name))
				github.label(ticket, name, app, "unlabeled");
	}
	/** The factory's pull request for a ticket, with the check of an App on it. */
	deliver(ticket: number, { merged = false, by = 22 } = {}) {
		const sha = String(ticket).padStart(40, "b");
		this.github.pulls.set(900 + ticket, {
			number: 900 + ticket,
			title: "Change",
			body: "",
			state: merged ? "closed" : "open",
			merged,
			merge_commit_sha: null,
			head: { ref: `factory/ticket-${ticket}`, sha },
			base: { ref: "main" },
			user: app,
		});
		this.github.checkRuns.push({
			id: ticket,
			name: "Factory / merge-eligibility",
			head_sha: sha,
			external_id: "",
			status: "completed",
			conclusion: "success",
			completed_at: "2027-03-10T12:00:00Z",
			output: {},
			app: { id: by },
		});
	}
	/** A ticket that went all the way, from its pull request to its end. */
	complete(ticket: number, by?: number) {
		this.deliver(ticket, { merged: true, ...(by !== undefined && { by }) });
		this.move(ticket, "completed");
		this.github.close(ticket, "owner");
	}
	/** Makes the project the factory's own repository. */
	becomeFactory() {
		const from = this.factoryRoot;
		this.factoryRoot = join(this.folder, "factory");
		// Only what the guide reads from it. The code and the packages are large.
		for (const name of [".agents", "agents", "skills", "teams", "vendor"])
			cpSync(join(from, name), join(this.factoryRoot, name), {
				recursive: true,
			});
		const manifest = readFileSync(join(from, "compatibility.json"), "utf8");
		writeFileSync(
			join(this.factoryRoot, "compatibility.json"),
			JSON.stringify({ ...JSON.parse(manifest), repository: "acme/shop" }),
		);
	}
	/** Merges a branch on GitHub into one new commit. */
	squash(branch: string) {
		this.propose(branch, "merged");
		this.#squash(branch);
	}
	#squash(branch: string) {
		const git = (...args: string[]) => this.#inOrigin(...args);
		const commit = git(
			...["-c", "user.name=GitHub", "-c", "user.email=github@example.com"],
			...["commit-tree", `${branch}^{tree}`, "-p", "main", "-m", "Merged"],
		);
		git("update-ref", "refs/heads/main", commit);
	}
	/** Lets commits fail here, as a check of the project's own would. */
	refuseCommits(isRefused: boolean) {
		const hook = join(this.project, ".git/hooks/pre-commit");
		if (isRefused)
			writeFileSync(hook, "#!/bin/sh\necho no >&2\nexit 1\n", { mode: 0o755 });
		else rmSync(hook);
	}
	commit(message: string, ...files: string[]) {
		this.git("add", "-A", "--", ...files);
		this.git("commit", "-qm", message);
	}
	saveKey(name: string, { privateKey }: { privateKey: string }) {
		const path = join(this.folder, `${name}.private-key.pem`);
		writeFileSync(path, privateKey);
		return path;
	}
	/** An App as its owner created it, installed the way the guide asks. */
	addApp(id: number, role: "engineering" | "review", over: Partial<App> = {}) {
		const { publicKey } = role === "engineering" ? engineeringKey : reviewKey;
		this.apps.set(id, {
			publicKey,
			slug: `acme-${role}`,
			permissions: { metadata: "read", ...appPermissions(role) },
			selection: "selected",
			...over,
		});
	}
	/** Another project of the owner that uses these Apps, and what they did there. */
	addNeighbor(
		name: string,
		ids: { engineering?: number; review?: number },
		over: Neighbor = {},
	) {
		const identities = Object.entries(ids).map(
			([role, id]) => `  ${role}: {appId: ${id}}\n`,
		);
		this.neighbors.set(name, {
			config: `identities:\n${identities.join("")}`,
			...over,
		});
	}

	/** A page of the owner's repositories, as the GraphQL API lists them. */
	#search({ body }: GitHubRequest) {
		const { query, variables } = body as {
			query: string;
			variables: { owner: string; path: string; after?: string };
		};
		const all = [...this.neighbors].filter(
			([, { isFork }]) => !(isFork && query.includes("isFork: false")),
		);
		const start = Number(variables.after ?? 0);
		const end = start + 100;
		return {
			data: {
				repositoryOwner: {
					repositories: {
						nodes: all.slice(start, end).map(([name, { config }]) => ({
							nameWithOwner: `${variables.owner}/${name}`,
							object:
								config !== undefined &&
								variables.path === "HEAD:.factory/config.yml"
									? { text: config }
									: null,
						})),
						pageInfo: {
							hasNextPage: end < all.length,
							endCursor: all.length ? String(end) : null,
						},
					},
				},
			},
		};
	}
	#neighborAnswer(path: string) {
		const [, name = "", rest] =
			/^\/repos\/acme\/([\w.-]+)\/([^?]+)/.exec(path) ?? [];
		const neighbor = this.neighbors.get(name);
		if (!neighbor) return undefined;
		const { checkSuites = [], comments = [], isSilent } = neighbor;
		const refusal = { message: "Resource not accessible" };
		if (isSilent) return { status: 403, headers: {}, body: refusal };
		const answer = (body: unknown) => ({ status: 200, headers: {}, body });
		if (rest === "commits/HEAD/check-suites")
			return answer({ check_suites: checkSuites.map((app) => ({ app })) });
		if (rest === "issues/comments")
			return answer(comments.map((app) => ({ performed_via_github_app: app })));
		return undefined;
	}

	#installation(
		token: Secret | undefined,
		isAboutApp: boolean,
	): GitHubResponse {
		const [header = "", body = "", signature = ""] =
			token?.reveal().split(".") ?? [];
		const answer = (status: number, body: object) => ({
			status,
			headers: {},
			body,
		});
		const id = Number(
			JSON.parse(Buffer.from(body, "base64url").toString()).iss,
		);
		const app = this.apps.get(id);
		if (!app) return answer(404, { message: "Integration not found" });
		const isSigned = verify(
			"RSA-SHA256",
			Buffer.from(`${header}.${body}`),
			createPublicKey(app.publicKey),
			Buffer.from(signature, "base64url"),
		);
		if (!isSigned)
			return answer(401, { message: "A JSON web token could not be decoded" });
		if (isAboutApp) return answer(200, { id, slug: app.slug });
		return app.selection
			? answer(200, {
					id: 99,
					app_id: id,
					app_slug: app.slug,
					suspended_at: null,
					permissions: app.permissions,
					repository_selection: app.selection,
				})
			: answer(404, { message: "Not Found" });
	}

	async #answer(request: GitHubRequest): Promise<GitHubResponse> {
		const { method, path } = request;
		const answer = (body: unknown, status = 200) => ({
			status,
			headers: {},
			body,
		});
		const factory = "/repos/JamesWJager/Software_Factory";
		if (path === factory) return answer({ default_branch: "main" });
		if (path.endsWith(`/compare/main...${factoryRevision}`))
			return this.comparison === undefined
				? answer({ message: "Not Found" }, 404)
				: answer(this.comparison);
		if (path === "/repos/acme/shop/installation" || path === "/app")
			return this.#installation(request.token, path === "/app");
		if (path === "/graphql") {
			const { query } = request.body as { query: string };
			if (query.includes("repositoryOwner"))
				return (await this.searchAnswer?.()) ?? answer(this.#search(request));
		}
		const neighbor = this.#neighborAnswer(path);
		if (neighbor) return neighbor;
		const { admin, owner, visibility } = this.repository;
		if (path === "/repos/acme/shop" && method === "GET")
			return answer({
				full_name: "acme/shop",
				default_branch: "main",
				owner,
				visibility,
				permissions: { admin },
				allow_merge_commit: this.methods.includes("merge"),
				allow_squash_merge: this.methods.includes("squash"),
				allow_rebase_merge: this.methods.includes("rebase"),
			});
		const merge = /^\/repos\/acme\/shop\/pulls\/(\d+)\/merge$/.exec(path);
		if (merge && method === "PUT") {
			this.github.requests.push({ method, path, body: request.body });
			return this.#merge(Number(merge[1]), request.body);
		}
		const workflow = "/repos/acme/shop/actions/workflows/software-factory.yml";
		if (path === `${workflow}/dispatches`) {
			this.github.requests.push({ method, path, body: request.body });
			this.runs.unshift({
				id: this.runs.length + 1,
				status: "completed",
				conclusion: this.runConclusion,
				html_url: "https://github.com/acme/shop/actions/runs/7",
			});
			if (this.repository.visibility === "public") this.#noticeLabels();
			return answer(undefined, 204);
		}
		if (path.startsWith(`${workflow}/runs?`))
			return answer({ workflow_runs: this.runs.slice(0, 1) });
		const response = await this.github.transport(request);
		// GitHub reports a label to the factory only in a private repository.
		const isLabel = /^\/repos\/acme\/shop\/issues\/\d+\/labels$/.test(path);
		if (isLabel && method === "POST" && response.status === 200)
			if (this.repository.visibility !== "public") this.#noticeLabels();
		return response;
	}
	/** The factory looks for pull requests that an admin lets through. */
	#noticeLabels() {
		if (this.github.variables.get("FACTORY_ENABLED")?.value === "false") return;
		for (const { number, state, labels } of this.github.pulls.values())
			if (
				state === "open" &&
				labels?.some(({ name }) => name === "skip-factory-review")
			)
				this.meanwhile.push(() => this.answerLabel(number));
	}

	/** What Git says in the factory's folder. Every version there is the same. */
	#inFactory([command, ...args]: string[]) {
		const ended = (code: number, stdout = "") => ({ code, stdout, stderr: "" });
		const place = (commit = "") => this.factoryCommits.indexOf(commit);
		if (command === "rev-parse") return ended(0, this.factoryRoot);
		if (command === "status") return ended(0, this.factoryChanges);
		if (command === "merge-base")
			return ended(place(args[1]) <= place(args[2]) ? 0 : 1);
		if (command === "log")
			return ended(place(args[2]) < 0 ? 128 : 0, "2027-03-01\n");
		const [commit, path = ""] = args[0]?.split(":") ?? [];
		const earlier =
			commit === factoryRevision ? undefined : this.earlierFiles.get(path);
		return ended(
			0,
			earlier ?? readFileSync(join(this.factoryRoot, path), "utf8"),
		);
	}

	readonly machine: Machine = {
		platform: process.platform,
		home: this.folder,
		nodeVersion: "24.1.0",
		run: async (command, args, { cwd, input = "" } = {}) => {
			this.commands.push({ command, args });
			const ended = (code: number | undefined, stdout = "", stderr = "") => ({
				code,
				stdout,
				stderr,
			});
			if (command === "gh") {
				if (!this.hasGh) return ended(undefined);
				if (args[0] === "--version") return ended(0, "gh version 2");
				if (args[0] === "run") return ended(0, this.failureLog);
				if (args[0] === "auth")
					return this.isSignedIn
						? ended(0, "gho_ownertoken0123456789\n")
						: ended(1, "", "no oauth token");
				const [, , name = "", , environment = ""] = args;
				this.saved.set(`${environment}/${name}`, input);
				const found = this.github.environments.get(environment);
				if (!found) return ended(1, "", "HTTP 404: Not Found");
				if (!found.secrets.includes(name)) found.secrets.push(name);
				return ended(0);
			}
			if (cwd === this.factoryRoot) return this.#inFactory(args);
			const { status, stdout, stderr } = spawnSync(command, args, {
				cwd,
				env: this.#environment,
				input,
				encoding: "utf8",
			});
			return ended(status ?? 1, stdout, stderr);
		},
		open: (address) => {
			this.opened.push(address);
		},
		github: (request) => this.#answer(request),
		checkCredential: async () => this.credential,
		wait: async () => this.meanwhile.shift()?.(),
		now: () => new Date("2027-03-10T12:00:00Z"),
	};

	/**
	 * Lets somebody walk through the guide. Every question has to be expected, in
	 * this order. After the last answer the person presses Ctrl+C.
	 */
	async walk(...answers: Answer[]) {
		const from = this.shown.length;
		const show = (text = "") => {
			this.shown.push(text);
		};
		const next = (question: string) => {
			const answer = answers.shift();
			if (!answer) throw new Stopped();
			if (!answer[0].test(question))
				throw Error(
					`Expected ${answer[0]}, but was asked:\n${this.shown.slice(-6).join("\n")}`,
				);
			return typeof answer[1] === "string" ? answer[1] : answer[1](this);
		};
		const ask = async (question: string, hint?: string) => {
			show(question);
			if (hint) show(hint);
			return next(question);
		};
		const terminal: Terminal = {
			heading: show,
			say: show,
			todo: ({ place, steps }) => {
				show(`Your turn, ${place}`);
				steps.forEach(show);
			},
			list: (texts) => texts.forEach(show),
			show,
			done: (text) => show(`✓ ${text}`),
			warn: (text) => show(`! ${text}`),
			choose: async ({ question, options, start = 0 }) => {
				show(question);
				for (const { label, about } of options) {
					show(label);
					if (about) show(about);
				}
				if (/^(yes|finish)\b/i.test(options[start]?.label ?? ""))
					throw Error(`Enter alone would say yes to: ${question}`);
				const answer = next(question);
				if (!answer) return start;
				const fitting = options.flatMap(({ label }, index) =>
					label.toLowerCase().startsWith(answer.toLowerCase()) ? [index] : [],
				);
				const [found, ...others] = fitting;
				if (found === undefined || others.length)
					throw Error(
						`"${answer}" fits ${fitting.length} options:\n${options.map(({ label }) => label).join("\n")}`,
					);
				return found;
			},
			ask,
			askSecret: ask,
		};
		let ending: "finished" | "stopped" = "finished";
		await guide({
			terminal,
			machine: this.machine,
			factory: { root: this.factoryRoot, revision: factoryRevision },
			project: this.given,
		}).catch((error) => {
			if (!(error instanceof Stopped)) throw error;
			show(error.message);
			ending = "stopped";
		});
		if (answers.length)
			throw Error(`Never asked: ${answers.map(([q]) => q).join(", ")}`);
		return { ending, text: this.shown.slice(from).join("\n") };
	}
}

// What a person answers on the way, in the usual order.
export const workflow = ".github/workflows/software-factory.yml";
export const installed = [
	".factory/config.yml",
	".factory/factory.lock",
	".factory/installation.json",
	workflow,
];
export const suggested: Answer = [/Do these choices fit/, ""];
export const github: Answer = [/create this on GitHub/, "yes"];
/** Opens the page of something to do, and comes back when it is done. */
export const openPage: Answer = [/come back here/, "open"];
export const isDone: Answer = [/come back here/, "I have"];
/** An App that the person has already, by its ID. */
export const ownApp = (
	role: "engineering" | "review",
	id: number,
): Answer[] => [
	[new RegExp(`Which App should be your ${role} App`), "Use another App"],
	[new RegExp(`App ID of the ${role} App`), String(id)],
];
/** A new App: form, ID, key file, and its deletion. */
export const newApp = (
	id: number,
	role: "engineering" | "review",
	key: { privateKey: string },
): Answer[] => [
	[new RegExp(`Which App should be your ${role} App`), "Make a new one"],
	openPage,
	isDone,
	[/What is the App ID/, String(id)],
	[/key file of/, (world) => world.saveKey(role, key)],
	[/delete .*pem/, "yes"],
];
export const engineering = newApp(11, "engineering", engineeringKey);
export const review = newApp(22, "review", reviewKey);
export const claude: Answer[] = [
	[/How do you want to pay/, "With an API key"],
	openPage,
	isDone,
	[/Paste it here/, claudeKey],
];
export const files: Answer = [/Should I do that/, "yes"];
export const rule: Answer = [/create this on GitHub/, "yes"];
export const test: Answer = [/Should I start it/, "yes"];
/** Leaves the first ticket for another day. */
export const later: Answer = [/What do you want to do/, "Not now"];
export const everything = [
	suggested,
	github,
	...engineering,
	...review,
	...claude,
	files,
	rule,
	test,
	later,
];
/** All of the setup but its last step. */
export const beforeLastStep = everything.slice(0, everything.indexOf(later));
/** Picks an entry of a menu by how it begins. */
export const pick = (label: string): Answer => [
	/What do you want to do|How do you want to go on|What should I do/,
	label,
];
/** Goes through the setup again, after one that is done. */
export const again = pick("Go through the setup");
/** Goes straight to the last step, after a setup that is done. */
export const comeBack = pick("Go on with the last step");
export const keepSaved: Answer[] = [
	[/keep this App/, ""],
	[/keep this App/, ""],
	[/keep this key/, ""],
];
