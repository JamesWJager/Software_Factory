import {
	linkSync,
	mkdirSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import {
	digest,
	installedDigests,
	manifestPath,
	planInstallation,
} from "./plan.js";

/** Writes beside the target and moves into place, so no partial file is seen. */
function writeFile(
	root: string,
	path: string,
	content: string,
	isNew: boolean,
) {
	const target = join(root, path);
	const temporary = `${target}.factory-${process.pid}`;
	mkdirSync(dirname(target), { recursive: true });
	writeFileSync(temporary, content, { flag: "wx" });
	try {
		// Unlike a rename, a link fails if the file appeared in the meantime.
		if (isNew) linkSync(temporary, target);
		else renameSync(temporary, target);
	} finally {
		rmSync(temporary, { force: true });
	}
}

/**
 * Applies an installation the owner approved. It plans again from the same input
 * and requires `approval` to be the digest of that plan, so nothing is written
 * if the project, the choices or the factory changed after the preview.
 */
export function applyInstallation(
	input: Parameters<typeof planInstallation>[0],
	approval: string,
) {
	const plan = planInstallation(input);
	if (approval !== plan.digest)
		throw Error("Approval does not match the current plan");
	if (plan.conflicts.length)
		throw Error(`Resolve conflicts first: ${plan.conflicts.join(", ")}`);
	const { projectRoot } = input;
	const recorded = installedDigests(projectRoot);
	for (const file of plan.files) {
		if (file.action === "create" || file.action === "update") {
			const { path, content, action } = file;
			writeFile(projectRoot, path, content, action === "create");
			recorded.set(path, digest(content));
		} else if (file.owner === "factory") {
			const current = readFileSync(join(projectRoot, file.path), "utf8");
			recorded.set(file.path, digest(current));
		}
	}
	const files = [...recorded].map(([path, sha]) => ({ path, digest: sha }));
	writeFile(
		projectRoot,
		manifestPath,
		`${JSON.stringify({ version: 1, files }, null, 2)}\n`,
		plan.mode !== "installed",
	);
	return plan;
}
