import { digest, readProjectFile, writeProjectFile } from "./files.js";
import { readManifest, recordOf, writeManifest } from "./manifest.js";
import { planInstallation } from "./plan.js";

/**
 * Applies an installation the owner approved. It plans again from the same input
 * and requires `approval` to be the digest of that plan, so nothing is written
 * if the project, the choices or the factory changed after the preview.
 *
 * The manifest names every intended write first. After an interruption, a new
 * plan can tell a finished write from a missing one and from an owner's edit.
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
	const manifest = readManifest(projectRoot);
	// Settle writes an earlier run did not confirm, by looking at what is there.
	for (const [path, { pending, ...recorded }] of manifest) {
		const current = readProjectFile(projectRoot, path);
		const written = current !== undefined && digest(current) === pending;
		manifest.set(
			path,
			written ? { ...recorded, ...recordOf(path, current) } : recorded,
		);
	}
	const writes = plan.files.filter((file) => "diff" in file);
	for (const { path, content } of writes)
		manifest.set(path, {
			digest: null,
			previous: readProjectFile(projectRoot, path) ?? null,
			...manifest.get(path),
			pending: digest(content),
		});
	for (const { path, owner, action } of plan.files) {
		const current = readProjectFile(projectRoot, path);
		const adopted = action === "unchanged" && owner === "factory";
		if (adopted && !manifest.has(path) && current !== undefined)
			manifest.set(path, { ...recordOf(path, current), previous: current });
	}
	writeManifest(projectRoot, manifest);
	for (const { path, content, action } of writes) {
		writeProjectFile(projectRoot, path, content, action === "create");
		const { pending: _, ...recorded } = manifest.get(path) ?? {
			previous: null,
		};
		manifest.set(path, { ...recorded, ...recordOf(path, content) });
	}
	writeManifest(projectRoot, manifest);
	return plan;
}
