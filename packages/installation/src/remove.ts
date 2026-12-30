import { readdirSync, rmdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { digest, readProjectFile, writeProjectFile } from "./files.js";
import { isAsWritten, readRecord, recordPath } from "./record.js";

export type Removal = {
	path: string;
	/** "gone": already removed, by the owner or by an interrupted removal. */
	action: "delete" | "restore" | "keep" | "gone";
};

/** Proposes how to undo an installation without losing anyone's edits. */
export function planRemoval(projectRoot: string) {
	const source = readProjectFile(projectRoot, recordPath);
	if (source === undefined) throw Error("No installation record");
	const record = readRecord(projectRoot);
	const files = [...record].map(([path, recorded]): Removal => {
		const current = readProjectFile(projectRoot, path);
		if (current === undefined) return { path, action: "gone" };
		if (!isAsWritten(recorded, current)) return { path, action: "keep" };
		return {
			path,
			action: recorded.previous === null ? "delete" : "restore",
		};
	});
	const current = [...record.keys()].map((path) => {
		const content = readProjectFile(projectRoot, path);
		return content === undefined ? null : digest(content);
	});
	return {
		files,
		digest: digest(JSON.stringify([files, source, current])),
	};
}

/**
 * Applies a removal the owner approved by its digest. The manifest goes last, so
 * an interrupted removal can be planned and finished again.
 */
export function removeInstallation(projectRoot: string, approval: string) {
	const plan = planRemoval(projectRoot);
	if (approval !== plan.digest)
		throw Error("Approval does not match the current plan");
	const record = readRecord(projectRoot);
	for (const { path, action } of plan.files) {
		const previous = record.get(path)?.previous;
		if (action === "delete") rmSync(join(projectRoot, path));
		else if (action === "restore" && typeof previous === "string")
			writeProjectFile(projectRoot, path, previous, false);
	}
	rmSync(join(projectRoot, recordPath));
	const directory = join(projectRoot, ".factory");
	if (!readdirSync(directory).length) rmdirSync(directory);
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
