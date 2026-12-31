import { createHash } from "node:crypto";
import {
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	copyCommit,
	git,
	gitSettings,
	megabyte,
	mergeCommits,
	remove,
} from "../../git/src/index.js";
import { largestChange } from "./contract.js";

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

const author = [
	"-c",
	"user.name=Software Factory",
	"-c",
	"user.email=factory@localhost",
];

/** Work that cannot be handed over. The message is for a person. */
export class UnusableChange extends Error {}

/** Nothing when there is none, also when a file took the place of its folder. */
function entryAt(path: string) {
	try {
		return lstatSync(path, { throwIfNoEntry: false });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOTDIR") return undefined;
		throw error;
	}
}

function contentOf(directory: string, path: string) {
	const place = join(directory, path);
	if (!entryAt(place)?.isFile()) return undefined;
	return createHash("sha256").update(readFileSync(place)).digest("hex");
}

/**
 * A copy of one commit for one run. An agent works in `directory`. The Git data
 * that decides what changed is made afterwards, in a place no agent has seen.
 */
export async function prepareWorkspace(options: {
	source: string;
	base: string;
	/** Another commit that the agent can compare with. */
	against?: string | undefined;
	/** Another commit that is merged into the base, conflicts included. */
	merge?: string | undefined;
	environment: Record<string, string | undefined>;
	/** Variables to pass on, beyond what every process needs. */
	allowed: readonly string[];
	/** Names that must not be present at all. */
	forbiddenSecrets: readonly string[];
}) {
	const { source, merge, environment, allowed, forbiddenSecrets } = options;
	let { base } = options;
	/** Commits that the agent can look at, without what came before them. */
	const others = new Set(
		[options.against, merge, merge && base].flatMap((commit) => commit ?? []),
	);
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
		if (merge !== undefined)
			base = (await mergeCommits(source, base, merge)).commit;
		const copy = await copyCommit(source, base, directory);
		try {
			await copy.inCopy("checkout", "-q", "--detach", base);
			await copy.inCopy("read-tree", base);
			await copy.inCopy("add", "--all");
			const changed = await copy.inCopy(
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
			await git(directory, ["fetch", "-q", "--depth=1", copy.root, base]);
			for (const other of others) {
				await copy.inCopy(
					"fetch",
					"-q",
					"--no-tags",
					"--depth=1",
					source,
					other,
				);
				await git(directory, ["fetch", "-q", "--depth=1", copy.root, other]);
			}
			await git(directory, ["update-ref", "--no-deref", "HEAD", base]);
			await git(directory, ["reset", "-q"]);
		} finally {
			remove(copy.root);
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
			const copy = await copyCommit(source, base, directory);
			const { inCopy } = copy;
			try {
				// Without file times, so that Git reads every file. An edit within
				// the same second would look like none otherwise.
				await inCopy("read-tree", base);
				await refuseWhatGitLosesSilently(directory, inCopy);
				await inCopy("add", "--all");
				for (const [path, content] of converted)
					if (contentOf(directory, path) === content)
						await inCopy(
							"--literal-pathspecs",
							"reset",
							"-q",
							base,
							"--",
							path,
						);
				const tree = (await inCopy("write-tree")).trim();
				const before = await inCopy("rev-parse", `${base}^{tree}`);
				// The files can be right as Git merged them. Validation looks for marks.
				if (tree === before.trim() && merge === undefined) return false;
				const commit = await inCopy(
					...author,
					"commit-tree",
					tree,
					"-p",
					base,
					"-m",
					"Proposed change",
				);
				await inCopy("update-ref", "refs/heads/proposed", commit.trim());
				await inCopy("symbolic-ref", "HEAD", "refs/heads/proposed");
				await inCopy("bundle", "create", "-q", bundle, "HEAD", `^${base}`);
				return true;
			} catch (error) {
				rmSync(bundle, { force: true });
				throw error;
			} finally {
				remove(copy.root);
			}
		},
	};
}

async function refuseWhatGitLosesSilently(
	directory: string,
	inCopy: (...args: string[]) => Promise<string>,
) {
	const list = async (...args: string[]) =>
		(await inCopy("ls-files", "-z", ...args)).split("\0").filter(Boolean);
	for (const entry of await list("--stage"))
		if (entry.startsWith("160000 ")) {
			const path = entry.slice(entry.indexOf("\t") + 1);
			const place = join(directory, path);
			const found = entryAt(place);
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
		size += entryAt(join(directory, path))?.size ?? 0;
	}
	if (size > largestChange)
		throw new UnusableChange(
			`It changed files of more than ${largestChange / megabyte} MB together`,
		);
}
