import type { Change } from "../../contracts/src/index.js";
import { printable } from "../../contracts/src/index.js";
import { largestChange } from "../../execution/src/index.js";
import {
	copyCommit,
	git,
	gitBytes,
	megabyte,
	mergeCommits,
	remove,
} from "../../git/src/index.js";

/** A reason not to use what a run left. The message is for a person. */
export class Refusal extends Error {}

const unreadable = "The change cannot be read";
const proposed = "refs/factory/proposed";
/** GitHub accepts these only from an App that may change workflows. */
const workflows = /^\.github\/workflows\//i;
/** Characters that change or hide how a name looks. */
const deceptive = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\\\ufffd]/u;
/** Joins several emoji into one, which is no deception. */
const joiner =
	/(?<=\p{Extended_Pictographic}\p{Emoji_Modifier}?\ufe0f?)\u200d(?=\p{Extended_Pictographic})/gu;
/** Their bytes are no lines. In any other file, whatever Git thinks, they are. */
const media =
	/\.(png|jpe?g|gif|webp|avif|ico|bmp|pdf|woff2?|ttf|otf|eot|mp3|mp4|webm|ogg|wav|zip|gz)$/i;
/** Few files lie deeper, and those of one change share most folders. */
const mostFoldersPerFile = 10;

const none = "0".repeat(40);
type Entry = { mode: string; type: string; id: string; size: number };
type Edit = { path: string; mode: string; blob: string; size: number };
type Size = { files: number; lines: number };
type Git = (...args: string[]) => Promise<string>;

/**
 * Reads the one commit in a bundle without checking out or running anything.
 * Fails unless it sits directly on the base, is no larger than `most` and holds
 * only ordinary files. A forged change can be made to exhaust whoever reads
 * it, so every step stays small until the one before has passed.
 *
 * With `merge`, the run started from that commit merged into the base. What it
 * did there is judged like any change, and no conflict may be left.
 */
export async function readChange(
	source: string,
	start: { base: string; merge?: string | undefined },
	bundle: string,
	most: Size,
): Promise<{ change: Change; size: Size }> {
	const { merge } = start;
	const base =
		merge === undefined
			? start.base
			: await mergeCommits(source, start.base, merge);
	const copy = await copyCommit(source, base);
	const { root, inCopy } = copy;
	const read: Git = (...args) => inCopy(...args).catch(blame);
	try {
		// This also proves that the file is a bundle, and no pointer to a folder.
		const heads = await read("bundle", "list-heads", bundle);
		if (!/^[a-f0-9]{40} HEAD\n$/.test(heads))
			throw new Refusal("The change is not one commit");
		await read("fetch", "-q", "--no-tags", bundle, `HEAD:${proposed}`);
		const commit = await read("cat-file", "commit", proposed);
		const [header = ""] = commit.split("\n\n");
		const parents = [...header.matchAll(/^parent (.*)$/gm)];
		if (parents.length !== 1 || parents[0]?.[1] !== base)
			throw new Refusal(`The change does not sit directly on ${base}`);
		const tree = (await read("rev-parse", `${proposed}^{tree}`)).trim();

		const edits = await compare(read, `${base}^{tree}`, tree, most.files);
		if (!edits.length && merge === undefined)
			throw new Refusal("It changes nothing");
		requireOrdinary(edits);
		await requireSameTree(copy, base, tree, edits);
		await requireDistinct(read, base, proposed);
		const lines = await countLines(read, base);
		if (lines > most.lines)
			throw new Refusal(
				`It changes ${lines} lines, and the project allows ${most.lines}`,
			);

		let published = edits;
		if (merge !== undefined) {
			await requireResolved(copy, tree, start.base, merge);
			// What the default branch brought is there already.
			await inCopy("fetch", "-q", "--no-tags", "--depth=1", source, merge);
			published = await compare(read, `${merge}^{tree}`, tree, Infinity);
			requireOrdinary(published);
		}
		const files: Change["files"] = [];
		for (const { path, mode, blob } of published)
			files.push({
				path,
				mode: mode === "100755" ? "100755" : "100644",
				content:
					blob === none
						? null
						: await gitBytes(root, [
								`--git-dir=${root}`,
								"cat-file",
								"blob",
								blob,
							]).catch(blame),
			});
		return {
			change: {
				base: start.base,
				...(merge !== undefined && { merge }),
				tree,
				files,
			},
			size: { files: edits.length, lines },
		};
	} finally {
		remove(root);
	}
}

/** Git marks each side of a conflict with the commit it comes from. */
async function requireResolved(
	{ inCopy }: Awaited<ReturnType<typeof copyCommit>>,
	tree: string,
	base: string,
	merge: string,
) {
	const marks = [`<<<<<<< ${base}`, `>>>>>>> ${merge}`];
	const found = await inCopy(
		"grep",
		"--name-only",
		"-z",
		"--text",
		"--fixed-strings",
		...marks.flatMap((mark) => ["-e", mark]),
		tree,
	).catch((error) => {
		// It ends like this when there is nothing to find.
		if (error.code === 1) return "";
		return blame(error);
	});
	const [first] = found.split("\0");
	if (first)
		throw new Refusal(
			`It left a conflict in ${printable(first.slice(tree.length + 1))}`,
		);
}

/**
 * Git fails on what the agent's job made, which is that job's fault, or because
 * this machine cannot go on, which is nobody's attempt.
 */
function blame(error: unknown): never {
	const { code, stderr } = error as { code?: unknown; stderr?: unknown };
	const isMachine =
		typeof code === "string" ||
		/no space left|cannot allocate|out of memory|quota exceeded|too many open/i.test(
			String(stderr),
		);
	throw isMachine ? error : new Refusal(unreadable);
}

async function entriesOf(read: Git, tree: string) {
	const lines = (await read("ls-tree", "-lz", tree))
		.split("\0")
		.filter(Boolean);
	return new Map(
		lines.map((line): [string, Entry] => {
			const tab = line.indexOf("\t");
			const [mode = "", type = "", id = "", size] = line
				.slice(0, tab)
				.split(/ +/);
			return [line.slice(tab + 1), { mode, type, id, size: Number(size) || 0 }];
		}),
	);
}

/** Lists the files that differ, and stops as soon as there are too many. */
async function compare(read: Git, base: string, tree: string, most: number) {
	const edits: Edit[] = [];
	const add = (edit: Edit) => {
		edits.push(edit);
		if (edits.length > most)
			throw new Refusal(
				`It changes more than the ${most} files that the project allows`,
			);
		if (edits.reduce((sum, { size }) => sum + size, 0) > largestChange)
			throw new Refusal(
				`It changes files of more than ${largestChange / megabyte} MB together`,
			);
	};
	const mostFolders = most * mostFoldersPerFile;
	let folders = 0;
	const walk = async (
		before: string | undefined,
		after: string | undefined,
		prefix: string,
	): Promise<void> => {
		folders += 1;
		if (folders > mostFolders)
			throw new Refusal(`It changes more than ${mostFolders} folders`);
		const nothing = new Map<string, Entry>();
		const old = before ? await entriesOf(read, before) : nothing;
		const now = after ? await entriesOf(read, after) : nothing;
		for (const name of new Set([...old.keys(), ...now.keys()])) {
			const [was, is] = [old.get(name), now.get(name)];
			if (was?.id === is?.id && was?.mode === is?.mode) continue;
			const path = `${prefix}${name}`;
			const [oldFolder, newFolder] = [was, is].map((entry) =>
				entry?.type === "tree" ? entry.id : undefined,
			);
			if (is && !newFolder)
				add({ path, mode: is.mode, blob: is.id, size: is.size });
			else if (was && !oldFolder) add({ path, mode: "0", blob: none, size: 0 });
			if (oldFolder || newFolder) await walk(oldFolder, newFolder, `${path}/`);
		}
	};
	await walk(base, tree, "");
	return edits.sort((a, b) => (a.path < b.path ? -1 : 1));
}

function requireOrdinary(edits: Edit[]) {
	for (const { path, mode } of edits) {
		const name = printable(path);
		if (deceptive.test(path.replace(joiner, "")))
			throw new Refusal(`It has a file whose name cannot be shown: ${name}`);
		if (workflows.test(path))
			throw new Refusal(`It changes ${name}, which only a person can change`);
		if (mode === "120000") throw new Refusal(`${name} is a link`);
		if (mode === "160000") throw new Refusal(`${name} is another repository`);
	}
}

/**
 * Makes the tree again from the files that were found. Git reads trees that it
 * would never write, with names such as `../x` or two files of one name, and
 * only a tree without such tricks comes out the same.
 */
async function requireSameTree(
	{ root, inCopy }: Awaited<ReturnType<typeof copyCommit>>,
	base: string,
	tree: string,
	edits: Edit[],
) {
	await inCopy("read-tree", base);
	// Whatever goes makes room first, so a file can replace a folder.
	const lines = [...edits]
		.sort((a, b) => Number(b.blob === none) - Number(a.blob === none))
		.map(({ path, mode, blob }) => `${mode} ${blob}\t${path}\0`);
	await git(
		root,
		[`--git-dir=${root}`, "update-index", "-z", "--index-info"],
		lines.join(""),
	).catch(blame);
	if ((await inCopy("write-tree").catch(blame)).trim() !== tree)
		throw new Refusal(unreadable);
}

/** On many computers, files or folders with such names replace each other. */
async function requireDistinct(read: Git, base: string, commit: string) {
	const spellings = async (revision: string) => {
		const found = new Map<string, Set<string>>();
		const listing = await read("ls-tree", "-rz", "--name-only", revision);
		for (const path of listing.split("\0").filter(Boolean)) {
			const parts = path.split("/");
			for (let depth = parts.length; depth > 0; depth--) {
				const place = parts.slice(0, depth).join("/");
				const folded = place.normalize("NFC").toLowerCase();
				const known = found.get(folded);
				// Then the folders around it are known as well.
				if (known?.has(place)) break;
				if (known) known.add(place);
				else found.set(folded, new Set([place]));
			}
		}
		return found;
	};
	const before = await spellings(base);
	for (const [folded, names] of await spellings(commit)) {
		const old = before.get(folded);
		const added = [...names].find((name) => !old?.has(name));
		// A project may already live with such names.
		if (names.size > 1 && added !== undefined)
			throw new Refusal(
				`${[...names].map(printable).join(" and ")} differ only in how they are written`,
			);
	}
}

/**
 * Added and removed lines together. A single odd character makes Git take a
 * file for binary and count nothing, so all lines of such a file count.
 */
async function countLines(read: Git, base: string) {
	const counts = await read(
		"diff-tree",
		"-r",
		"-z",
		"--numstat",
		"--no-renames",
		"--no-ext-diff",
		"--no-textconv",
		base,
		proposed,
	);
	let sum = 0;
	for (const record of counts.split("\0").filter(Boolean)) {
		const [added = "", removed = "", ...rest] = record.split("\t");
		const path = rest.join("\t");
		if (added !== "-") sum += Number(added) + Number(removed);
		else if (!media.test(path))
			for (const commit of [base, proposed]) {
				const listed = await read("ls-tree", "-z", commit, "--", path);
				if (listed)
					sum += (await read("cat-file", "blob", `${commit}:${path}`)).split(
						"\n",
					).length;
			}
	}
	return sum;
}
