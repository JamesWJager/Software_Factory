import { existsSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { z } from "zod";
import {
	createClient,
	type GitHubClient,
} from "../../../../adapters/github/src/client.js";
import { GitHubError } from "../../../../adapters/github/src/http.js";
import {
	readCompatibility,
	workflowPath,
} from "../../../../packages/distribution/src/index.js";
import {
	agentsPath,
	configPath,
	lockPath,
	manifestPath,
	readProjectFile,
} from "../../../../packages/installation/src/index.js";
import { redact, Secret } from "../../../../packages/secrets/src/index.js";
import type { Machine } from "./machine.js";
import { cleanPath } from "./paths.js";
import type { Problem, Walk } from "./walk.js";

/** What a program said about a failure, without anything secret in it. */
export const reasonOf = (
	{ stdout, stderr }: { stdout: string; stderr: string },
	secrets: Secret[] = [],
) =>
	redact((stderr.trim() || stdout.trim()).slice(-1500), secrets)
		.split(/\s*\n\s*/)
		.join(" ");

/** For a problem on GitHub's side, or one that only its words explain. */
export const tryLater =
	"Fix what it says, if that is in your hands. Otherwise wait a minute.";

/** Git in one folder. */
export function gitIn(machine: Machine, cwd: string) {
	const run = (...args: string[]) => machine.run("git", args, { cwd });
	return {
		run,
		async read(...args: string[]) {
			const output = await run(...args);
			if (output.code !== 0)
				throw Error(`Git could not do its part: ${reasonOf(output)}`);
			return output.stdout.trimEnd();
		},
	};
}
export type Git = ReturnType<typeof gitIn>;

export type Project = {
	root: string;
	/** Its name on GitHub, as `owner/name`. */
	repository: string;
	owner: { login: string; isOrganization: boolean };
	/** The default branch. */
	branch: string;
	/** Anybody can read it. GitHub then reports less to its workflows. */
	isPublic: boolean;
	client: GitHubClient;
	/** Reads another repository with the same sign-in. */
	connect: (repository: string) => GitHubClient;
	git: Git;
};

const settingsOf = ({ login, isOrganization }: Project["owner"]) =>
	isOrganization
		? `https://github.com/organizations/${login}/settings`
		: "https://github.com/settings";
/** The pages of GitHub a person needs on the way. */
export const pages = ({ repository, owner }: Project) => ({
	apps: `${settingsOf(owner)}/apps`,
	newApp: `${settingsOf(owner)}/apps/new`,
	rules: `https://github.com/${repository}/settings/rules`,
	variables: `https://github.com/${repository}/settings/variables/actions`,
	environments: `https://github.com/${repository}/settings/environments`,
	actions: `https://github.com/${repository}/actions`,
	issues: `https://github.com/${repository}/issues`,
	pull: (number: number) => `https://github.com/${repository}/pull/${number}`,
	compare: (base: string, branch: string) =>
		`https://github.com/${repository}/compare/${encodeURIComponent(base)}...${branch}?expand=1`,
});

/** Reads the repository out of an address that Git uses for github.com. */
export const repositoryOf = (address: string) =>
	/^(?:https:\/\/(?:[^/@]+@)?|ssh:\/\/git@|git@)(?:www\.)?github\.com[/:]([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/i.exec(
		address.trim(),
	)?.[1];

async function findFolder(walk: Walk, given: string | undefined) {
	const { machine } = walk;
	let answer = given;
	for (;;) {
		answer ??= cleanPath(
			await walk.ask(
				"Which folder is your project in?",
				"Type its path, or drag the folder into this window. Then press Enter.",
			),
			machine,
		);
		const folder = resolve(answer);
		answer = undefined;
		if (!existsSync(folder)) {
			walk.warn(`There is no folder at ${folder}.`);
			continue;
		}
		const found = await machine.run("git", ["rev-parse", "--show-toplevel"], {
			cwd: folder,
		});
		if (found.code === undefined)
			throw Error(
				"This needs Git. Install it from https://git-scm.com, then start again.",
			);
		if (found.code === 0) return realpathSync(found.stdout.trim());
		walk.warn(`${folder} is not a Git repository.`);
	}
}

const signIn = "gh auth login --hostname github.com --web";

/** Uses the sign-in of the GitHub CLI, so nobody has to make or copy a token. */
async function readToken({ machine }: Walk): Promise<Problem | Secret> {
	const { code } = await machine.run("gh", ["--version"]);
	if (code === undefined)
		return {
			text: "This needs the GitHub CLI, a small program by GitHub. It saves your keys on GitHub, encrypted.",
			steps: [
				"Install it from the page.",
				"Close this window, open a new one and start the guide again there, so that the new program is found.",
			],
			page: "https://cli.github.com",
		};
	const found = await machine.run("gh", [
		"auth",
		"token",
		"--hostname",
		"github.com",
	]);
	const token = found.stdout.trim();
	return found.code === 0 && token
		? new Secret(token)
		: {
				text: "The GitHub CLI is not signed in yet. Sign in with the account that owns the project.",
				commands: [signIn],
			};
}

const repositorySchema = z.object({
	full_name: z.string(),
	default_branch: z.string().min(1),
	owner: z.object({ login: z.string(), type: z.string() }),
	visibility: z.string().optional(),
	permissions: z.object({ admin: z.boolean() }).optional(),
});

/** The guide runs from one copy, whose version stays fixed while the project changes. */
function explainOwnFolder(walk: Walk, factoryRoot: string): never {
	const { repository } = readCompatibility(factoryRoot);
	const copy = "../software-factory-project";
	walk.warn(
		"This is the folder the factory itself runs from, so it can't be the project as well.",
	);
	walk.say(
		"To set up a project of yours, start again with the path of its folder.",
	);
	walk.say(
		"To let the factory work on its own repository, make a second copy of it on this computer and use that as the project. You need no second repository on GitHub, because both folders belong to the same one. First read which limits belong there:",
	);
	walk.show(
		`https://github.com/${repository}/blob/main/docs/installation.md#set-the-factory-up-on-its-own-repository`,
	);
	walk.say("Then run this here, in the factory's folder:");
	walk.show(
		`git clone https://github.com/${repository}.git ${copy}\npnpm guide ${copy}`,
	);
	throw Error("Nothing was changed. The project needs another folder.");
}

/** Finds the project here and on GitHub, and makes sure the guide may set it up. */
export async function findProject(
	walk: Walk,
	factoryRoot: string,
	given: string | undefined,
): Promise<{ project: Project; token: Secret }> {
	const { machine } = walk;
	const needed = readCompatibility(factoryRoot).node;
	if (Number(machine.nodeVersion.split(".")[0]) < needed)
		throw Error(
			`This needs Node ${needed} or newer, and you have ${machine.nodeVersion}. Get it from https://nodejs.org, then start again.`,
		);
	const root = await findFolder(walk, given);
	if (root === realpathSync(factoryRoot)) explainOwnFolder(walk, factoryRoot);
	const git = gitIn(machine, root);
	const connect = (repository: string, token: Secret) =>
		createClient({
			transport: machine.github,
			repository,
			token,
			wait: machine.wait,
			now: machine.now,
		});

	let result: { project: Project; token: Secret } | undefined;
	await walk.untilFixed(async () => {
		// Read each time, because the person may have signed in again meanwhile.
		const token = await readToken(walk);
		if (!(token instanceof Secret)) return token;
		// The address as written, not as other settings of Git may change it.
		const { stdout } = await git.run("config", "--get", "remote.origin.url");
		const name = repositoryOf(stdout);
		const remote = (action: string) =>
			`git remote ${action} origin https://github.com/<owner>/<name>.git`;
		if (!name)
			return stdout.trim()
				? {
						text: "The remote called origin does not name a repository on github.com that I recognize.",
						steps: [
							"Give it the full address with the command below. Put in the owner and the name.",
						],
						commands: [remote("set-url")],
					}
				: {
						text: "This project has no connection to a repository on github.com yet.",
						place: "on GitHub's website and in another terminal window",
						steps: [
							"Create a repository on GitHub.",
							"Connect your project to it with the command below. Put in its owner and name.",
							"Push your project to it.",
						],
						commands: [remote("add")],
					};
		const push = await git.run("config", "--get-all", "remote.origin.pushurl");
		if (
			push.stdout
				.split("\n")
				.filter(Boolean)
				.some(
					(address) =>
						repositoryOf(address)?.toLowerCase() !== name.toLowerCase(),
				)
		)
			return {
				text: `Git gets this project from ${name}, but pushes it somewhere else. The factory's files would not arrive.`,
				commands: ["git config --unset-all remote.origin.pushurl"],
			};
		try {
			const found = await connect(name, token).get("", repositorySchema);
			if (!found.permissions?.admin)
				return {
					text: `You are signed in with an account that cannot change the settings of ${found.full_name}. Sign in with one that can, or ask its owner to make you an admin.`,
					commands: [signIn],
				};
			result = {
				token,
				project: {
					root,
					git,
					repository: found.full_name,
					owner: {
						login: found.owner.login,
						isOrganization: found.owner.type === "Organization",
					},
					branch: found.default_branch,
					isPublic: found.visibility === "public",
					client: connect(found.full_name, token),
					connect: (repository) => connect(repository, token),
				},
			};
			return undefined;
		} catch (error) {
			if (!(error instanceof GitHubError)) throw error;
			if (error.kind === "unauthorized")
				return {
					text: "GitHub no longer accepts your sign-in. Please sign in again.",
					commands: [signIn],
				};
			if (error.kind === "not-found")
				return {
					text: `GitHub shows no repository ${name} to the account you are signed in with. Check the name, or sign in with the right account.`,
					commands: [signIn],
				};
			return {
				text: `GitHub did not answer as expected. ${error.message}.`,
				steps: [tryLater],
				place: "before I try again",
			};
		}
	});
	if (!result) throw Error("No project");
	return result;
}

/** Fails when the folder of the factory holds more than the commit it is at. */
export async function requireUnchanged(git: Git, factoryRoot: string) {
	const changed = await git.read("status", "--porcelain", "-uno");
	if (changed)
		throw Error(
			`Somebody changed files of the factory in ${factoryRoot}. Your project can only run a version that is on GitHub. Undo the changes there, then start again:\n${changed}`,
		);
}

/**
 * A project's workflow names the exact version of the factory it runs. So this
 * copy has to be one that GitHub has, without changes of its own.
 */
export async function checkFactory(
	walk: Walk,
	factoryRoot: string,
	revision: string,
	token: Secret,
) {
	const { machine } = walk;
	await requireUnchanged(gitIn(machine, factoryRoot), factoryRoot);
	const { repository } = readCompatibility(factoryRoot);
	const client = createClient({
		transport: machine.github,
		repository,
		token,
		wait: machine.wait,
	});
	const main = await client.defaultBranch();
	const comparison = await client
		.get(
			`/compare/${encodeURIComponent(main)}...${revision}`,
			z.object({ status: z.string(), behind_by: z.number() }),
		)
		.catch((error) => {
			if (error instanceof GitHubError && error.kind === "not-found")
				throw Error(
					`GitHub does not have this version of the factory (${revision.slice(0, 7)}), so your project could not run it. Get a version from https://github.com/${repository}, then start again.`,
				);
			throw error;
		});
	if (comparison.status === "identical")
		return walk.done("Your copy of the factory is the latest version");
	const isOlder = comparison.status === "behind";
	walk.warn(
		isOlder
			? `There is a newer version of the factory. Yours is ${comparison.behind_by} ${comparison.behind_by === 1 ? "change" : "changes"} behind.`
			: "This version of the factory is not part of its main branch, so nobody has accepted it yet.",
	);
	walk.say(
		"To get the latest version, stop here with Ctrl+C and run this in the factory's folder. Then start again.",
	);
	walk.show(`git switch ${main}\ngit pull\npnpm install --frozen-lockfile`);
	if (
		!(await walk.confirm("Do you want to go on with the version you have?", {
			yes: "set the project up with this version",
			no: "stop here, so that I can get the latest version first",
		}))
	)
		walk.stop("Get the latest version, then start again.");
}

const owned = [configPath, lockPath, manifestPath, workflowPath];
/** The files of the factory in this project, whether they are there or gone. */
export async function factoryFiles({ git, branch, root }: Project) {
	const records = await Promise.all(
		["HEAD", `origin/${branch}`].map(
			async (commit) =>
				(await git.run("show", `${commit}:${manifestPath}`)).stdout,
		),
	);
	const wroteGuidance = [
		...records,
		readProjectFile(root, manifestPath) ?? "",
	].some((manifest) => manifest.includes(`"${agentsPath}"`));
	return wroteGuidance ? [...owned, agentsPath] : owned;
}

/** Whether the default branch on GitHub holds a file. */
export async function isOnGitHub(
	{ git, branch }: Project,
	path: string = manifestPath,
) {
	const { code } = await git.run("cat-file", "-e", `origin/${branch}:${path}`);
	return code === 0;
}

/** The copy of the factory that the guide runs from. */
export type Factory = { root: string; revision: string };
/** Whether the project is the factory's own repository, which has limits. */
export const isOwnProject = ({ repository }: Project, { root }: Factory) =>
	readCompatibility(root).repository.toLowerCase() === repository.toLowerCase();

/** What a file says on the default branch, which is what the factory goes by. */
export const readOnGitHub = ({ git, branch }: Project, path: string) =>
	git.read("show", `origin/${branch}:${path}`);

export async function currentBranch({ git }: Project) {
	return (await git.run("symbolic-ref", "--short", "-q", "HEAD")).stdout.trim();
}

/** Gets the default branch from GitHub, also into a clone of another one. */
export async function fetchBranch({ git, branch }: Project) {
	const fetched = await git.run("fetch", "--quiet", "origin", branch);
	if (fetched.code !== 0)
		throw Error(
			`Git could not get the branch ${branch} from GitHub. It said: ${reasonOf(fetched)}`,
		);
	await git.read("update-ref", `refs/remotes/origin/${branch}`, "FETCH_HEAD");
}

/** Files that differ from the last commit, whether Git knows them or not. */
export async function changedFiles({ git }: Project, paths: string[] = []) {
	const status = await git.read(
		"status",
		"--porcelain=v1",
		"-z",
		"--no-renames",
		"--untracked-files=all",
		"--",
		...paths,
	);
	return status
		.split("\0")
		.filter(Boolean)
		.map((entry) => entry.slice(3));
}

async function distance({ git, branch }: Project) {
	const counts = await git.read(
		"rev-list",
		"--left-right",
		"--count",
		`HEAD...origin/${branch}`,
	);
	const [ahead = 0, behind = 0] = counts.split(/\s+/).map(Number);
	return { ahead, behind };
}

const shorten = (files: string[]) =>
	files.length > 6
		? `${files.slice(0, 6).join(", ")} and ${files.length - 6} more`
		: files.join(", ");

/**
 * Whether commits that GitHub's default branch lacks change only the factory's
 * files. Each one counts by itself, because a later one can hide what it added.
 */
export async function isOnlyFactory(project: Project, commit: string) {
	const { git, branch } = project;
	const changed = await git.read(
		"log",
		"--format=",
		"--name-only",
		"--no-renames",
		"-m",
		"-z",
		`origin/${branch}..${commit}`,
	);
	const files = await factoryFiles(project);
	return changed
		.split("\0")
		.filter(Boolean)
		.every((file) => files.includes(file));
}

/**
 * Makes sure the project's folder is what GitHub has, apart from the factory's
 * own files that an earlier walk left. Otherwise the guide would plan for an
 * outdated project, or send somebody's unfinished work along.
 */
export async function checkFolder(walk: Walk, project: Project) {
	const { git, branch, root } = project;
	const inFolder = (...commands: string[]) => [`cd "${root}"`, ...commands];
	await walk.untilFixed(async () => {
		try {
			await fetchBranch(project);
		} catch (error) {
			return {
				text: `${error instanceof Error ? error.message : error}`,
				steps: [
					"If the repository on GitHub is still empty, push your project to it first.",
					"Otherwise fix what Git says above.",
				],
			};
		}
		const current = await currentBranch(project);
		if (current !== branch)
			return {
				text: `Your project is on ${current || "no branch"}. The factory is set up on ${branch}.`,
				commands: inFolder(`git switch ${branch}`),
			};
		const files = await factoryFiles(project);
		const isForeign = (file: string) => !files.includes(file);
		const foreign = (await changedFiles(project)).filter(isForeign);
		if (foreign.length)
			return {
				text: `Your project has changes that are not in a commit: ${shorten(foreign)}. They have to stay apart from the factory's files.`,
				steps: ["Commit and push these changes, or undo them."],
			};
		const { ahead, behind } = await distance(project);
		if (ahead) {
			if (!(await isOnlyFactory(project, "HEAD")))
				return {
					text: `Your project has commits of yours that are not on GitHub yet. Push them first.`,
					commands: inFolder(`git push origin ${branch}`),
				};
			if (behind)
				return {
					text: "Both your folder and GitHub have new commits. Put yours on top.",
					commands: inFolder(`git pull --rebase origin ${branch}`),
				};
		}
		if (behind) {
			walk.warn(
				`Your folder is ${behind} ${behind === 1 ? "commit" : "commits"} behind GitHub.`,
			);
			if (
				!(await walk.confirm("Should I bring it up to date with git pull?", {
					yes: "get what is new on GitHub into your folder",
					no: "change nothing, and stop the guide here",
				}))
			)
				walk.stop("The guide needs an up-to-date folder.");
			const pulled = await git.run(
				"merge",
				"--ff-only",
				"--quiet",
				`origin/${branch}`,
			);
			if (pulled.code !== 0)
				return {
					text: `Git could not do that. It said: ${reasonOf(pulled)}`,
					steps: ["Fix what Git says above."],
				};
		}
		return undefined;
	});
}

/** Whether these files can be committed at all, before anybody writes them. */
export async function ignoredFiles({ git }: Project, files: string[]) {
	// It ends with 1 when it finds none.
	const { stdout } = await git.run("check-ignore", "--", ...files);
	return stdout.split("\n").filter(Boolean);
}
