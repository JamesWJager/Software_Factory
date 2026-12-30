import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { parseInput } from "../../contracts/src/index.js";

const version = z.number().int().positive();
/**
 * What belongs together in one release. The commit that holds this file is the
 * revision of all its parts: runtime, workflow, agents and skills.
 */
const releaseSchema = z.strictObject({
	version: z.literal(1),
	runtime: z.string().regex(/^\d+\.\d+\.\d+$/),
	/** Where entry points get the runtime from. A fork names itself here. */
	repository: z.string().regex(/^[\w-][\w.-]*\/[\w-][\w.-]*$/),
	/** The oldest major version of Node the runtime works with. */
	node: version,
	/** The interface between a project's workflow and the runtime. */
	entryPoint: version,
	/** The formats this runtime reads and writes. */
	formats: z.strictObject({
		config: version,
		lock: version,
		installation: version,
		state: version,
	}),
	skills: z.string().regex(/^[a-f0-9]{40}$/),
});
export type Release = z.infer<typeof releaseSchema>;

export const releasePath = "compatibility.json";
export const readRelease = (factoryRoot: string): Release =>
	parseInput(
		releaseSchema,
		JSON.parse(readFileSync(join(factoryRoot, releasePath), "utf8")),
		"compatibility manifest",
	);
