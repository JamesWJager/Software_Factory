import type { z } from "zod";

/** Validates input at a boundary. The error names fields, never their values. */
export function parseInput<T>(
	schema: z.ZodType<T>,
	input: unknown,
	name: string,
): T {
	const result = schema.safeParse(input);
	if (result.success) return result.data;
	const fields = result.error.issues.map((i) => i.path.join(".") || "root");
	throw Error(`Invalid ${name}: ${[...new Set(fields)].join(", ")}`);
}
export type { Change } from "./change.js";
export {
	checkName,
	checkStates,
	clearingLabel,
	isClearingLabel,
	mergeCheck,
	mergeDecision,
	type ProjectCheck,
	rulesetName,
	upToDateRule,
} from "./checks.js";
export { loggable, printable } from "./printable.js";
export { joinWithin } from "./text.js";
