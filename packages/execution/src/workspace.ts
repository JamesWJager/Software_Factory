import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
	chmodSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
} from "node:fs";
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
/**
 * Settings that carry a credential. An included file counts as one, since
 * actions/checkout can keep its token there.
 */
const credentialSettings =
	/^(http\..*extraheader|credential\.|url\.|include(if\..*)?\.path=)|:\/\/[^/\s]*@/im;

/** Keeps the settings of the machine out of Git. */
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
const megabyte = 1024 * 1024;
const largestChange = 50 * megabyte;

/** Work that cannot be handed over. The message is for a person. */
export class UnusableChange extends Error {}

async function git(cwd: string, args: string[]) {
	const { stdout } = await run("git", args, {
		cwd,
		env: { PATH: process.env.PATH ?? "", HOME: cwd, ...gitSettings },
		maxBuffer: 64 * megabyte,
		timeout: 120_000,
	});
	return stdout;
}

/** A copy of the project's history up to one commit, with a work tree elsewhere. */
async function openRecord(source: string, base: string, directory: string) {
	const root = mkdtempSync(join(tmpdir(), "factory-record-"));
	const inRecord = (...args: string[]) =>
		git(root, [`--git-dir=${root}`, `--work-tree=${directory}`, ...args]);
	try {
		await git(root, ["init", "-q", "--bare", root]);
		await inRecord("fetch", "-q", "--no-tags", "--depth=1", source, base);
	} catch (error) {
		remove(root);
		throw error;
	}
	return { root, inRecord };
}

function contentOf(directory: string, path: string) {
	const place = join(directory, path);
	if (!lstatSync(place, { throwIfNoEntry: false })?.isFile()) return undefined;
	return createHash("sha256").update(readFileSync(place)).digest("hex");
}

/** Deletes a folder whatever permissions an agent left behind. */
function remove(root: string) {
	const options = { recursive: true, force: true, maxRetries: 5 } as const;
	try {
		rmSync(root, options);
	} catch {
		const unlock = (path: string) => {
			chmodSync(path, 0o700);
			for (const entry of readdirSync(path, { withFileTypes: true }))
				if (entry.isDirectory()) unlock(join(path, entry.name));
		};
		try {
			unlock(root);
			rmSync(root, options);
		} catch {
			// The machine is thrown away too. The report matters more.
		}
	}
}

/**
 * A copy of one commit for one run. An agent works in `directory`. The Git data
 * that decides what changed is made afterwards, in a place no agent has seen.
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
	const [directory, home, temporary] = ["project", "home", "tmp"].map((name) =>
		join(root, name),
	) as [string, string, string];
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

	/** Files that differ from their commit only by Git's line-ending settings. */
	const converted = new Map<string, string | undefined>();
	try {
		for (const path of [directory, home, temporary]) mkdirSync(path);
		const settings = await git(source, ["config", "--includes", "--list"]);
		if (credentialSettings.test(settings))
			throw Error("The checkout holds credentials for GitHub");
		const record = await openRecord(source, base, directory);
		try {
			await record.inRecord("checkout", "-q", "--detach", base);
			await record.inRecord("read-tree", base);
			await record.inRecord("add", "--all");
			const changed = await record.inRecord(
				"diff",
				"--cached",
				"--name-only",
				"-z",
				base,
			);
			for (const path of changed.split("\0").filter(Boolean))
				converted.set(path, contentOf(directory, path));
			// The agent's own repository: the same commit, and no remote.
			await git(directory, ["init", "-q"]);
			await git(directory, ["fetch", "-q", "--depth=1", record.root, base]);
			await git(directory, ["update-ref", "--no-deref", "HEAD", base]);
			await git(directory, ["reset", "-q"]);
		} finally {
			remove(record.root);
		}
	} catch (error) {
		remove(root);
		const reason = error instanceof Error ? error.message : String(error);
		throw Error(`Cannot prepare a workspace: ${reason}`);
	}

	return {
		directory,
		environment: agentEnvironment,
		dispose: () => remove(root),
		/**
		 * Puts everything the agent changed into one commit on the base and writes
		 * it to a bundle. Answers false when nothing changed. Files the project
		 * ignores are left out, as in any commit.
		 */
		async collect(bundle: string): Promise<boolean> {
			const record = await openRecord(source, base, directory);
			const { inRecord } = record;
			try {
				// Without file times, so that Git reads every file. An edit within
				// the same second would look like none otherwise.
				await inRecord("read-tree", base);
				await refuseWhatGitLosesSilently(directory, inRecord);
				await inRecord("add", "--all");
				for (const [path, content] of converted)
					if (contentOf(directory, path) === content)
						await inRecord(
							"--literal-pathspecs",
							"reset",
							"-q",
							base,
							"--",
							path,
						);
				const tree = (await inRecord("write-tree")).trim();
				const before = await inRecord("rev-parse", `${base}^{tree}`);
				if (tree === before.trim()) return false;
				const commit = await inRecord(
					...author,
					"commit-tree",
					tree,
					"-p",
					base,
					"-m",
					"Proposed change",
				);
				await inRecord("update-ref", "refs/heads/proposed", commit.trim());
				await inRecord("symbolic-ref", "HEAD", "refs/heads/proposed");
				await inRecord("bundle", "create", "-q", bundle, "HEAD", `^${base}`);
				return true;
			} catch (error) {
				rmSync(bundle, { force: true });
				throw error;
			} finally {
				remove(record.root);
			}
		},
	};
}

async function refuseWhatGitLosesSilently(
	directory: string,
	inRecord: (...args: string[]) => Promise<string>,
) {
	const list = async (...args: string[]) =>
		(await inRecord("ls-files", "-z", ...args)).split("\0").filter(Boolean);
	for (const entry of await list("--stage"))
		if (entry.startsWith("160000 ")) {
			const path = entry.slice(entry.indexOf("\t") + 1);
			const place = join(directory, path);
			const found = lstatSync(place, { throwIfNoEntry: false });
			if (found?.isDirectory() && readdirSync(place).length)
				throw new UnusableChange(`It left files inside the submodule ${path}`);
		}
	let size = 0;
	for (const path of await list(
		"--others",
		"--modified",
		"--exclude-standard",
	)) {
		// Git names a folder only when it is a repository of its own.
		if (path.endsWith("/"))
			throw new UnusableChange(
				`It left another Git repository at ${path.slice(0, -1)}`,
			);
		size +=
			lstatSync(join(directory, path), { throwIfNoEntry: false })?.size ?? 0;
	}
	if (size > largestChange)
		throw new UnusableChange(
			`It changed files of more than ${largestChange / megabyte} MB together`,
		);
}
