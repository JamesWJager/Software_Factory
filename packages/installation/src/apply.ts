import { digest, readProjectFile, writeProjectFile } from "./files.js";
import { planInstallation } from "./plan.js";
import { readRecord, writeRecord } from "./record.js";

/**
 * Applies an installation the owner approved. It plans again from the same input
 * and requires `approval` to be the digest of that plan, so nothing is written
 * if the project, the choices or the factory changed after the preview.
 *
 * The manifest records every intended write first. After an interruption, a new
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
	const record = readRecord(projectRoot);
	for (const file of plan.files) {
		const recorded = record.get(file.path);
		const current = readProjectFile(projectRoot, file.path);
		if (file.action === "create" || file.action === "update")
			record.set(file.path, {
				digest: null,
				previous: current ?? null,
				...recorded,
				pending: digest(file.content),
			});
		else if (file.owner === "factory" && !recorded && current !== undefined)
			record.set(file.path, { digest: digest(current), previous: current });
	}
	writeRecord(projectRoot, record);
	for (const file of plan.files)
		if (file.action === "create" || file.action === "update")
			writeProjectFile(
				projectRoot,
				file.path,
				file.content,
				file.action === "create",
			);
	for (const [path, { pending, ...recorded }] of record)
		if (pending) record.set(path, { ...recorded, digest: pending });
	writeRecord(projectRoot, record);
	return plan;
}
