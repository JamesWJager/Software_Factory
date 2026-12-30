import { lstatSync, readdirSync, rmdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
	digest,
	readProjectFile,
	temporarySuffix,
	writeProjectFile,
} from "./files.js";
import { isAsWritten, manifestPath, readManifest } from "./manifest.js";

export type Removal = {
	path: string;
	/** "gone": already removed, by the owner or by an interrupted removal. */
	action: "delete" | "restore" | "keep" | "gone";
};

/** Proposes how to undo an installation without losing anyone's edits. */
export function planRemoval(projectRoot: string) {
	const source = readProjectFile(projectRoot, manifestPath);
	if (source === undefined) throw Error("No installation manifest");
	const current: (string | null)[] = [];
	const files = [...readManifest(projectRoot)].map(
		([path, recorded]): Removal => {
			const found = lstatSync(join(projectRoot, path), {
				throwIfNoEntry: false,
			});
			// An owner may have replaced the file with a link or a folder.
			if (found && !found.isFile()) return { path, action: "keep" };
			const content = readProjectFile(projectRoot, path);
			current.push(content === undefined ? null : digest(content));
			if (content === undefined) return { path, action: "gone" };
			if (!isAsWritten(recorded, content)) return { path, action: "keep" };
			return {
				path,
				action: recorded.previous === null ? "delete" : "restore",
			};
		},
	);
	return { files, digest: digest(JSON.stringify([files, source, current])) };
}

/**
 * Applies a removal the owner approved by its digest. The manifest goes last, so
 * an interrupted removal can be planned and finished again.
 */
export function removeInstallation(projectRoot: string, approval: string) {
	const plan = planRemoval(projectRoot);
	if (approval !== plan.digest)
		throw Error("Approval does not match the current plan");
	const manifest = readManifest(projectRoot);
	for (const { path, action } of plan.files) {
		const previous = manifest.get(path)?.previous;
		if (action === "delete") rmSync(join(projectRoot, path));
		else if (action === "restore" && typeof previous === "string")
			writeProjectFile(projectRoot, path, previous, false);
	}
	for (const path of [...manifest.keys(), manifestPath])
		rmSync(join(projectRoot, path + temporarySuffix), { force: true });
	rmSync(join(projectRoot, manifestPath));
	// Innermost first, and only what is empty now.
	for (const name of [".factory", ".github/workflows", ".github"]) {
		const directory = join(projectRoot, name);
		const found = lstatSync(directory, { throwIfNoEntry: false });
		if (found?.isDirectory() && !readdirSync(directory).length)
			rmdirSync(directory);
	}
	return plan;
}

const explanations: Record<Removal["action"], string> = {
	delete: "The factory created it",
	restore: "Goes back to what was there before the factory",
	keep: "You edited it, so it stays",
	gone: "Already removed",
};

export function renderRemoval(plan: ReturnType<typeof planRemoval>) {
	return [
		...plan.files.map(
			({ path, action }) =>
				`${action.padEnd(10)}${path}: ${explanations[action]}`,
		),
		"",
		"Everything else in the project stays, including issues and pull requests.",
		"",
		`Plan ${plan.digest}`,
	].join("\n");
}
