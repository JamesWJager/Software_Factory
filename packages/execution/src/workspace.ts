import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

/** Credentials of a workflow job that could reach GitHub or act as the job. */
const jobCredentials = [
	"GITHUB_TOKEN",
	"GH_TOKEN",
	"ACTIONS_ID_TOKEN_REQUEST_TOKEN",
	"ACTIONS_RUNTIME_TOKEN",
];

/** Keeps the settings of the machine and of the project out of Git. */
const gitSettings = {
	GIT_CONFIG_GLOBAL: "/dev/null",
	GIT_CONFIG_NOSYSTEM: "1",
	GIT_TERMINAL_PROMPT: "0",
};
const author = [
	"-c",
	"user.name=Software Factory",
	"-c",
	"user.email=factory@localhost",
];

/**
 * A copy of one commit for one run. An agent works in `directory`. The Git data
 * that decides what changed is kept elsewhere, so an agent can do anything to
 * its own copy without changing how its work is read.
 */
export async function prepareWorkspace(options: {
	source: string;
	base: string;
	environment: Record<string, string | undefined>;
	/** Variables to pass on, beyond what every process needs. */
	allowed: readonly string[];
	/** Names that must not be present at all. */
	forbiddenSecrets: readonly string[];
}) {
	const { source, base, environment, allowed, forbiddenSecrets } = options;
	// An agent can read what its parent process was started with.
	for (const name of [...jobCredentials, ...forbiddenSecrets])
		if (environment[name]) throw Error(`${name} must not be where agents run`);

	const root = mkdtempSync(join(tmpdir(), "factory-run-"));
	const dispose = () => rmSync(root, { recursive: true, force: true });
	const [directory, home, temporary, record] = [
		"project",
		"home",
		"tmp",
		"record.git",
	].map((name) => join(root, name)) as [string, string, string, string];
	const agentEnvironment: Record<string, string> = {
		PATH: environment.PATH ?? "",
		LANG: "C.UTF-8",
		HOME: home,
		TMPDIR: temporary,
		...gitSettings,
	};
	for (const name of allowed) {
		const value = environment[name];
		if (value) agentEnvironment[name] = value;
	}
	const git = async (args: string[]) => {
		const { stdout } = await run("git", args, {
			cwd: root,
			env: { PATH: environment.PATH ?? "", HOME: root, ...gitSettings },
			maxBuffer: 64 * 1024 * 1024,
		});
		return stdout.trim();
	};
	const inRecord = (...args: string[]) =>
		git([`--git-dir=${record}`, `--work-tree=${directory}`, ...args]);

	try {
		for (const path of [directory, home, temporary]) mkdirSync(path);
		const settings = await git(["-C", source, "config", "--local", "--list"]);
		if (
			/^(http\..*extraheader|credential\.|url\.)|:\/\/[^/\s]*@/im.test(settings)
		)
			throw Error("The checkout holds credentials for GitHub");
		await git(["init", "-q", "--bare", record]);
		await inRecord("fetch", "-q", "--no-tags", "--depth=1", source, base);
		await inRecord("checkout", "-q", "--detach", base);
		// The agent's own repository, with the same commit and no remote.
		await git(["init", "-q", directory]);
		await git(["-C", directory, "fetch", "-q", "--depth=1", record, base]);
		await git(["-C", directory, "checkout", "-q", "-f", "--detach", base]);
	} catch (error) {
		dispose();
		const reason = error instanceof Error ? error.message : String(error);
		throw Error(`Cannot prepare a workspace: ${reason}`);
	}

	return {
		directory,
		environment: agentEnvironment,
		dispose,
		/**
		 * Puts everything the agent changed into one commit on the base and writes
		 * it to a bundle. Answers false when nothing changed.
		 */
		async collect(bundle: string): Promise<boolean> {
			await inRecord("add", "--all");
			const tree = await inRecord("write-tree");
			if (tree === (await inRecord("rev-parse", `${base}^{tree}`)))
				return false;
			const commit = await inRecord(
				...author,
				"commit-tree",
				tree,
				"-p",
				base,
				"-m",
				"Proposed change",
			);
			await inRecord("update-ref", "refs/heads/proposed", commit);
			await inRecord("symbolic-ref", "HEAD", "refs/heads/proposed");
			await inRecord("bundle", "create", "-q", bundle, "HEAD", `^${base}`);
			return true;
		},
	};
}
