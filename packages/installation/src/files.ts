import { createHash } from "node:crypto";
import {
	linkSync,
	lstatSync,
	mkdirSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

export const digest = (content: string) =>
	createHash("sha256").update(content).digest("hex");

/**
 * Reads a regular file, refusing links so a plan never leaves the project. The
 * lines end as the factory writes them. Git for Windows changes that in a
 * checkout by default, and it must not look like an edit.
 */
export function readProjectFile(
	root: string,
	path: string,
): string | undefined {
	const parts = path.split("/");
	for (const [index] of parts.entries()) {
		const current = parts.slice(0, index + 1).join("/");
		const found = lstatSync(join(root, current), { throwIfNoEntry: false });
		if (!found) return undefined;
		if (index < parts.length - 1 && !found.isDirectory())
			throw Error(`${current} is not a regular directory`);
		if (index === parts.length - 1 && !found.isFile())
			throw Error(`${current} is not a regular file`);
	}
	return readFileSync(join(root, path), "utf8").replaceAll("\r\n", "\n");
}

export const temporarySuffix = ".factory-tmp";

/** Writes beside the target and moves into place, so no partial file is seen. */
export function writeProjectFile(
	root: string,
	path: string,
	content: string,
	isNew: boolean,
) {
	const target = join(root, path);
	const temporary = target + temporarySuffix;
	mkdirSync(dirname(target), { recursive: true });
	// An interrupted write may have left one behind.
	rmSync(temporary, { force: true });
	writeFileSync(temporary, content, { flag: "wx" });
	try {
		// Unlike a rename, a link fails if the file appeared in the meantime.
		if (isNew) linkSync(temporary, target);
		else renameSync(temporary, target);
	} finally {
		rmSync(temporary, { force: true });
	}
}
