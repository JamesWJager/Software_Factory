import { parse } from "yaml";
import { z } from "zod";
import {
	type Compatibility,
	compatibilityPath,
	pinnedRevision,
	readCompatibility,
	workflowPath,
} from "../../../../packages/distribution/src/index.js";
import {
	configPath,
	lockPath,
	manifestPath,
	readProjectFile,
} from "../../../../packages/installation/src/index.js";
import type { Git } from "../guide/project.js";

/** One version of the factory, as people see it. */
export type Version = { runtime: string; revision: string; date: string };

const formatsSchema = z.looseObject({
	runtime: z.string(),
	formats: z.record(z.string(), z.number()),
});
type Formats = z.infer<typeof formatsSchema>["formats"];

const getHistory =
	"In the factory's folder, run git pull, or git fetch --unshallow if you cloned only a part of it. Then try again. If that does not help, remove the factory from the project with pnpm guide and set it up again.";

/** The day of a commit, or nothing when Git does not know it. */
export async function dateOf(git: Git, revision: string) {
	const { code, stdout } = await git.run(
		...["log", "-1", "--format=%cs", revision, "--"],
	);
	return code === 0 ? stdout.trim() : undefined;
}

/**
 * Reads files of the version that a project runs. Git keeps every commit as it
 * was, so the folder of the new version can say what an earlier one had.
 */
async function readInstalled(git: Git, revision: string) {
	const date = await dateOf(git, revision);
	if (date === undefined)
		throw Error(
			`The project uses version ${revision.slice(0, 7)} of the factory, which this copy of the factory does not know. ${getHistory}`,
		);
	const read = async (path: string) => {
		const { code, stdout } = await git.run("show", `${revision}:${path}`);
		return code === 0 ? stdout : undefined;
	};
	const declared = formatsSchema.safeParse(
		JSON.parse((await read(compatibilityPath)) ?? "null"),
	);
	if (!declared.success)
		throw Error(
			`The project uses version ${revision.slice(0, 7)} of the factory, which does not say which formats it writes. Only v0.1.0 and later can be upgraded.`,
		);
	const { runtime, formats } = declared.data;
	return {
		version: { runtime, revision, date },
		formats,
		read,
	};
}

/** Fails unless the installed version came before this one. */
async function requireEarlier(git: Git, installed: string, next: string) {
	const isBefore = async (first: string, second: string) =>
		(await git.run("merge-base", "--is-ancestor", first, second)).code === 0;
	if (await isBefore(installed, next)) return;
	const [from, to] = [installed, next].map((name) => name.slice(0, 7));
	throw Error(
		(await isBefore(next, installed))
			? `The project already uses a newer version of the factory (${from}) than this copy has (${to}). Going back is not supported, because an older version may not understand what the newer one wrote. To get the newest version, run git pull in the factory's folder.`
			: `This copy of the factory can't tell whether its version (${to}) is newer than the one the project uses (${from}), because neither is part of the other. ${getHistory}`,
	);
}

/** What a file says, or nothing when it is missing or broken. */
const attempt = <T>(read: () => T) => {
	try {
		return read();
	} catch {
		// Whoever plans the files afterwards says what is wrong with it.
		return undefined;
	}
};
const numbered = z.looseObject({ version: z.number() });
/** Fails for a format that this version cannot read, before anything else. */
function requireKnownFiles(projectRoot: string, { formats }: Compatibility) {
	const text = (path: string) => readProjectFile(projectRoot, path) ?? "";
	const files = [
		[configPath, formats.config, () => parse(text(configPath))],
		[lockPath, formats.lock, () => JSON.parse(text(lockPath))],
		[manifestPath, formats.installation, () => JSON.parse(text(manifestPath))],
	] as const;
	for (const [path, known, read] of files) {
		const found = attempt(() => numbered.parse(read()).version);
		if (found !== undefined && found !== known)
			throw Error(
				`${path} has format ${found}, and this version of the factory reads only format ${known}.${found > known ? " A newer version wrote it. To get the newest version, run git pull in the factory's folder." : ""}`,
			);
	}
}

/** The same for what the installed version writes, such as its own records. */
function requireKnownFormats(installed: Formats, { formats }: Compatibility) {
	for (const [name, known] of Object.entries(formats)) {
		const found = installed[name];
		if (found !== known)
			throw Error(
				`The project's version of the factory writes its ${name} in format ${found ?? "unknown"}, and this version reads only format ${known}.`,
			);
	}
}
const lockSchema = z.object({ factory: z.string().regex(/^[a-f0-9]{40}$/) });

/** The commit that the project runs, if its files name one. */
export function installedRevision(projectRoot: string) {
	const text = (path: string) => readProjectFile(projectRoot, path) ?? "";
	// The workflow decides what runs. It is also written last, so after an
	// interrupted upgrade it still names the earlier version.
	return (
		pinnedRevision(text(workflowPath)) ??
		attempt(() => lockSchema.parse(JSON.parse(text(lockPath))).factory)
	);
}

/** The folder of a version of the factory, and its commit. */
export type Source = { root: string; revision: string; git: Git };

/** What a version says that came before this one. Anything else is refused. */
export async function readEarlier(
	{ root, revision, git }: Source,
	installed: string,
) {
	const before = await readInstalled(git, installed);
	await requireEarlier(git, installed, revision);
	requireKnownFormats(before.formats, readCompatibility(root));
	return before;
}

/**
 * Compares the version a project runs with this one. Nothing when they are the
 * same. It fails where going on would be wrong, and says why. Every way to
 * another version asks here first.
 */
export async function findMove(factory: Source, projectRoot: string) {
	requireKnownFiles(projectRoot, readCompatibility(factory.root));
	const installed = installedRevision(projectRoot);
	// Without one, an interrupted setup has only begun.
	return installed === undefined || installed === factory.revision
		? undefined
		: readEarlier(factory, installed);
}

/** Fails for a commit that only this computer has, because no project gets it. */
export async function requirePublished({ revision, git }: Source) {
	const branches = await git.read(
		...["for-each-ref", "--count=1", "--contains", revision, "refs/remotes"],
	);
	if (!branches)
		throw Error(
			`The version in the factory's folder (${revision.slice(0, 7)}) is not on GitHub as far as Git knows, and your project could not load it from there. In that folder, run git switch main and git pull, then try again.`,
		);
}
