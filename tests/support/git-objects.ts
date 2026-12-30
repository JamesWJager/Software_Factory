import { createHash } from "node:crypto";

export type Entry = { mode: string; sha: string };
/** Every file in a tree by its full path, the way `git ls-tree -r` lists it. */
export type Files = Map<string, Entry>;

/** The object name Git itself would give this content. */
export function gitObject(type: string, content: Buffer) {
	return createHash("sha1")
		.update(`${type} ${content.length}\0`)
		.update(content)
		.digest("hex");
}
export const blobSha = (content: Buffer | string) =>
	gitObject("blob", Buffer.from(content));

export function treeSha(files: Files): string {
	const entries = new Map<string, Entry>();
	const folders = new Map<string, Files>();
	for (const [path, entry] of files) {
		const [name = "", ...rest] = path.split("/");
		if (!rest.length) entries.set(name, entry);
		else {
			const folder = folders.get(name) ?? new Map();
			folder.set(rest.join("/"), entry);
			folders.set(name, folder);
		}
	}
	for (const [name, folder] of folders)
		entries.set(name, { mode: "40000", sha: treeSha(folder) });
	// Git sorts folders as if their names ended with a slash.
	const key = ([name, { mode }]: [string, Entry]) =>
		Buffer.from(mode === "40000" ? `${name}/` : name);
	const sorted = [...entries].sort((a, b) => Buffer.compare(key(a), key(b)));
	return gitObject(
		"tree",
		Buffer.concat(
			sorted.flatMap(([name, { mode, sha }]) => [
				Buffer.from(`${mode} ${name}\0`),
				Buffer.from(sha, "hex"),
			]),
		),
	);
}
