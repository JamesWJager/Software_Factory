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
export async function gitBytes(cwd: string, args: string[]): Promise<Buffer> {
	const { stdout } = await run("git", args, {
		cwd,
		env: { PATH: process.env.PATH ?? "", HOME: cwd, ...gitSettings },
		maxBuffer: 64 * megabyte,
		timeout: 120_000,
		encoding: "buffer",
	});
	return stdout;
}
export const git = async (cwd: string, args: string[]) =>
	(await gitBytes(cwd, args)).toString("utf8");

/**
 * A repository of its own with one commit of the project and nothing else. The
 * files of a work tree can live elsewhere.
 */
export async function openRepository(
	source: string,
	base: string,
	workTree?: string,
) {
	const root = mkdtempSync(join(tmpdir(), "factory-record-"));
	const inRepository = (...args: string[]) =>
		git(root, [
			`--git-dir=${root}`,
			...(workTree ? [`--work-tree=${workTree}`] : []),
			...args,
		]);
	try {
		await git(root, ["init", "-q", "--bare", root]);
		await inRepository("fetch", "-q", "--no-tags", "--depth=1", source, base);
	} catch (error) {
		remove(root);
		throw error;
	}
	return { root, inRepository };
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
