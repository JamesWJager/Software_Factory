import { execFile } from "node:child_process";
import { chmodSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

export const megabyte = 1024 * 1024;

/** Keeps the settings of the machine out of Git. */
export const gitSettings = {
	GIT_CONFIG_GLOBAL: "/dev/null",
	GIT_CONFIG_NOSYSTEM: "1",
	GIT_TERMINAL_PROMPT: "0",
};

/** Runs Git without the settings of the machine or the variables of the job. */
export async function gitBytes(
	cwd: string,
	args: string[],
	input = "",
): Promise<Buffer> {
	const running = run("git", args, {
		cwd,
		env: { PATH: process.env.PATH ?? "", HOME: cwd, ...gitSettings },
		maxBuffer: 64 * megabyte,
		timeout: 120_000,
		encoding: "buffer",
	});
	// Git may end without reading it all. Its exit tells why.
	running.child.stdin?.on("error", () => {}).end(input);
	return (await running).stdout;
}
export const git = async (...call: Parameters<typeof gitBytes>) =>
	(await gitBytes(...call)).toString("utf8");

/**
 * Copies one commit of the project into a bare repository of its own, which
 * nobody else has seen. Its work tree can be a folder elsewhere.
 */
export async function copyCommit(
	source: string,
	base: string,
	workTree?: string,
) {
	const root = mkdtempSync(join(tmpdir(), "factory-copy-"));
	const inCopy = (...args: string[]) =>
		git(root, [
			`--git-dir=${root}`,
			...(workTree ? [`--work-tree=${workTree}`] : []),
			...args,
		]);
	try {
		await git(root, ["init", "-q", "--bare", root]);
		await inCopy("fetch", "-q", "--no-tags", "--depth=1", source, base);
	} catch (error) {
		remove(root);
		throw error;
	}
	return { root, inCopy };
}

/** Git knows this tree without having it. */
const emptyTree = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

/**
 * Merges another commit into one and stores the result in this checkout, with
 * the marks of Git where both changed the same lines. The same two commits
 * always give the same commit, so several machines can work from it. It has only
 * the first as its parent, because no agent's work is finished yet, and its
 * message names the conflicts.
 */
export async function mergeCommits(
	source: string,
	base: string,
	other: string,
): Promise<{ commit: string; conflicts: string[] }> {
	const merged = await git(source, [
		// Files in the project could tell Git to hide or drop a conflict.
		`--attr-source=${emptyTree}`,
		"merge-tree",
		"--write-tree",
		"--name-only",
		"--messages",
		"-z",
		base,
		other,
	]).catch((error) => {
		// It ends like this when there are conflicts.
		if (error.code === 1) return String(error.stdout);
		throw error;
	});
	// First the tree and the files in conflict, up to an empty entry. Then, for
	// each message, how many files it is about, the files, its kind and its text.
	const parts = merged.split("\0");
	const [tree = ""] = parts;
	const end = parts.indexOf("");
	const messages: string[] = [];
	for (let at = end + 1; parts[at]; ) {
		const kind = at + Number(parts[at]) + 1;
		if (parts[kind]?.startsWith("CONFLICT"))
			messages.push(parts[kind + 1]?.trim() ?? "");
		at = kind + 2;
	}
	const author = "Software Factory <factory@localhost> 0 +0000";
	const commit = `tree ${tree}\nparent ${base}\nauthor ${author}\ncommitter ${author}\n\nMerge ${other}\n\n${messages.join("\n")}\n`;
	return {
		commit: (
			await git(
				source,
				["hash-object", "-w", "-t", "commit", "--stdin"],
				commit,
			)
		).trim(),
		conflicts: parts.slice(1, end),
	};
}

/** Deletes a folder whatever permissions an agent left behind. */
export function remove(root: string) {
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
