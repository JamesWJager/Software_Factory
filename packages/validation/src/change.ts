import type { Change } from "../../contracts/src/index.js";
import { largestChange } from "../../execution/src/index.js";
import {
	gitBytes,
	megabyte,
	openRepository,
	remove,
} from "../../git/src/index.js";

/** A reason not to use what a run left. The message is for a person. */
export class Refusal extends Error {}

const unreadable = "The change cannot be read";
const proposed = "refs/factory/proposed";
/** GitHub accepts these only from an App that may change workflows. */
const workflows = /^\.github\/workflows\//i;
/** Characters that change or hide how a name looks. */
const deceptive = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\\]/u;

type Edit = { path: string; mode: string; blob: string };

/**
 * Reads the one commit in a bundle without checking out or running anything.
 * Fails unless it sits directly on the base and holds only ordinary files.
 */
export async function readChange(
	source: string,
	base: string,
	bundle: string,
): Promise<{ change: Change; lines: number }> {
	const { root, inRepository } = await openRepository(source, base);
	/** Runs Git on what the agent's job made, so a failure is its fault. */
	const read = async (...args: string[]) => {
		try {
			return await inRepository(...args);
		} catch {
			throw new Refusal(unreadable);
		}
	};
	try {
		// This also proves that the file is a bundle, and no pointer to a folder.
		const heads = await read("bundle", "list-heads", bundle);
		if (!/^[a-f0-9]{40} HEAD\n$/.test(heads))
			throw new Refusal("The change is not one commit");
		await read(
			"-c",
			"fetch.fsckObjects=true",
			"fetch",
			"-q",
			"--no-tags",
			bundle,
			`HEAD:${proposed}`,
		);
		const commit = await read("cat-file", "commit", proposed);
		const [header = ""] = commit.split("\n\n");
		const parents = [...header.matchAll(/^parent (.*)$/gm)].map(
			([, sha]) => sha,
		);
		if (parents.length !== 1 || parents[0] !== base)
			throw new Refusal(`The change does not sit directly on ${base}`);
		const tree = (await read("rev-parse", `${proposed}^{tree}`)).trim();

		const edits = parseEdits(
			await read("diff-tree", "-r", "-z", "--no-renames", base, proposed),
		);
		if (!edits.length) throw new Refusal("It changes nothing");
		const listing = parseListing(await read("ls-tree", "-rlz", proposed));
		requireOrdinary(edits);
		requireDistinct(edits, [...listing.keys()]);
		const size = edits.reduce(
			(sum, { path }) => sum + (listing.get(path) ?? 0),
			0,
		);
		if (size > largestChange)
			throw new Refusal(
				`It changes files of more than ${largestChange / megabyte} MB together`,
			);

		const files: Change["files"] = [];
		for (const { path, mode, blob } of edits)
			files.push({
				path,
				mode: mode === "100755" ? "100755" : "100644",
				content:
					mode === "000000"
						? null
						: await gitBytes(root, [
								`--git-dir=${root}`,
								"cat-file",
								"blob",
								blob,
							]).catch(() => {
								throw new Refusal(unreadable);
							}),
			});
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
		return { change: { base, tree, files }, lines: countLines(counts) };
	} finally {
		remove(root);
	}
}

/** Reads `:<old mode> <mode> <old blob> <blob> <status>`, each with a path. */
function parseEdits(raw: string): Edit[] {
	const parts = raw.split("\0").slice(0, -1);
	const edits: Edit[] = [];
	for (let i = 0; i + 1 < parts.length; i += 2) {
		const [, mode = "", , blob = ""] = (parts[i] ?? "").split(" ");
		edits.push({ path: parts[i + 1] ?? "", mode, blob });
	}
	return edits;
}

/** The size of every file by its path. */
function parseListing(raw: string) {
	return new Map(
		raw
			.split("\0")
			.filter(Boolean)
			.map((line) => {
				const tab = line.indexOf("\t");
				const size = line.slice(0, tab).split(/ +/)[3];
				return [line.slice(tab + 1), Number(size) || 0] as const;
			}),
	);
}

/** Added and removed lines together. Git counts none in a binary file. */
const countLines = (raw: string) =>
	raw
		.split("\0")
		.flatMap((line) => line.split("\t").slice(0, 2))
		.reduce((sum, count) => sum + (Number(count) || 0), 0);

function requireOrdinary(edits: Edit[]) {
	for (const { path, mode } of edits) {
		if (deceptive.test(path) || path.includes("\ufffd"))
			throw new Refusal(
				`It has a file whose name cannot be shown: ${JSON.stringify(path).replace(/[^ -~]/gu, "?")}`,
			);
		if (workflows.test(path))
			throw new Refusal(`It changes ${path}, which only a person can change`);
		if (mode === "120000") throw new Refusal(`${path} is a link`);
		if (mode === "160000") throw new Refusal(`${path} is another repository`);
	}
}

/** Two such files would replace each other on many computers. */
function requireDistinct(edits: Edit[], paths: string[]) {
	const fold = (path: string) => path.normalize("NFKC").toLowerCase();
	const changed = new Set(edits.map(({ path }) => fold(path)));
	const seen = new Map<string, string>();
	for (const path of paths) {
		const folded = fold(path);
		if (!changed.has(folded)) continue;
		const other = seen.get(folded);
		if (other !== undefined)
			throw new Refusal(
				`${other} and ${path} differ only in how they are written`,
			);
		seen.set(folded, path);
	}
}
