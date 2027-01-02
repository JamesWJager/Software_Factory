import { z } from "zod";
import {
	withoutAdjustments,
	workflowPath,
} from "../../distribution/src/index.js";
import { digest, readProjectFile, writeProjectFile } from "./files.js";

export const configPath = ".factory/config.yml";
export const lockPath = ".factory/factory.lock";
export const agentsPath = "AGENTS.md";
export const manifestPath = ".factory/installation.json";

export const sha256 = z.string().regex(/^[a-f0-9]{64}$/);

const recordedFileSchema = z.strictObject({
	/** What the factory last wrote, or null before its first write finished. */
	digest: sha256.nullable(),
	/** The content before the factory first wrote, or null if there was none. */
	previous: z.string().nullable(),
	/** The digest without what the project may adjust, if there is such a thing. */
	unadjusted: sha256.optional(),
	/** What a write that has not been confirmed was going to leave behind. */
	pending: sha256.optional(),
});
export type RecordedFile = z.infer<typeof recordedFileSchema>;

/** What to remember about a file that was written. */
export function recordOf(path: string, content: string) {
	const rest = path === workflowPath ? withoutAdjustments(content) : undefined;
	return {
		digest: digest(content),
		...(rest !== undefined && { unadjusted: digest(rest) }),
	};
}

/**
 * The installation manifest: what the factory owns and what was there before.
 * The project can edit it, so it may only name paths the factory installs.
 * Otherwise a changed manifest could make removal delete unrelated files.
 */
export const manifestSchema = z.strictObject({
	version: z.literal(2),
	files: z.partialRecord(
		z.enum([configPath, lockPath, workflowPath, agentsPath]),
		recordedFileSchema,
	),
});

export function readManifest(root: string): Map<string, RecordedFile> {
	const source = readProjectFile(root, manifestPath);
	if (source === undefined) return new Map();
	let input: unknown;
	try {
		input = JSON.parse(source);
	} catch {
		throw Error("Invalid installation manifest");
	}
	// Version 1 never left development and lacks what removal needs to know.
	if (z.object({ version: z.literal(1) }).safeParse(input).success)
		throw Error(
			`An unreleased factory wrote this installation manifest. Delete ${manifestPath} and run setup again.`,
		);
	const result = manifestSchema.safeParse(input);
	if (!result.success) throw Error("Invalid installation manifest");
	return new Map(Object.entries(result.data.files));
}

/** Whether a write began whose end nobody recorded. */
export const isInterrupted = (root: string) =>
	[...readManifest(root).values()].some(({ pending }) => pending);

export function writeManifest(root: string, files: Map<string, RecordedFile>) {
	const manifest = { version: 2, files: Object.fromEntries(files) };
	const content = `${JSON.stringify(manifest, null, 2)}\n`;
	const current = readProjectFile(root, manifestPath);
	if (current !== content)
		writeProjectFile(root, manifestPath, content, current === undefined);
}

/** Whether writing the file loses nobody's edit. A missing file has none. */
export function isAsWritten(
	recorded: RecordedFile | undefined,
	current: string | undefined,
) {
	if (current === undefined) return true;
	const found = digest(current);
	return found === recorded?.digest || found === recorded?.pending;
}
