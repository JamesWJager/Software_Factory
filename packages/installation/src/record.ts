import { z } from "zod";
import { digest, readProjectFile, writeProjectFile } from "./files.js";

export const configPath = ".factory/config.yml";
export const lockPath = ".factory/factory.lock";
export const agentsPath = "AGENTS.md";
export const recordPath = ".factory/installation.json";

export const sha256 = z.string().regex(/^[a-f0-9]{64}$/);

const recordedFileSchema = z.strictObject({
	/** What the factory last wrote, or null before its first write finished. */
	digest: sha256.nullable(),
	/** The content before the factory first wrote, or null if there was none. */
	previous: z.string().nullable(),
	/** What a write that has not been confirmed was going to leave behind. */
	pending: sha256.optional(),
});
export type RecordedFile = z.infer<typeof recordedFileSchema>;

/**
 * The installation manifest: what the factory owns and what was there before.
 * The project can edit it, so it may only name paths the factory installs.
 * Otherwise a changed manifest could make removal delete unrelated files.
 */
const manifestSchema = z.strictObject({
	version: z.literal(1),
	files: z.partialRecord(
		z.enum([configPath, lockPath, agentsPath]),
		recordedFileSchema,
	),
});

export function readRecord(root: string): Map<string, RecordedFile> {
	const source = readProjectFile(root, recordPath);
	if (source === undefined) return new Map();
	let input: unknown;
	try {
		input = JSON.parse(source);
	} catch {
		throw Error("Invalid installation manifest");
	}
	const result = manifestSchema.safeParse(input);
	if (!result.success) throw Error("Invalid installation manifest");
	return new Map(Object.entries(result.data.files));
}

export function writeRecord(root: string, record: Map<string, RecordedFile>) {
	const manifest = { version: 1, files: Object.fromEntries(record) };
	const content = `${JSON.stringify(manifest, null, 2)}\n`;
	const current = readProjectFile(root, recordPath);
	if (current !== content)
		writeProjectFile(root, recordPath, content, current === undefined);
}

/** Whether the factory left the file this way, so that nobody's edit is lost. */
export function isAsWritten(
	recorded: RecordedFile | undefined,
	current: string | undefined,
) {
	const found = current === undefined ? null : digest(current);
	return (
		found === (recorded?.digest ?? null) ||
		(found !== null && found === recorded?.pending)
	);
}
