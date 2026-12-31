import type { ProjectConfig } from "../../config/src/index.js";
import { categorize, type ProtectedCategory } from "../../policy/src/index.js";

export const sizes = ["trivial", "small", "medium", "large"] as const;
export type Complexity = (typeof sizes)[number];

/** The smallest size whose limits hold this many files and changed lines. */
export const sizeOf = (
	{ complexity }: ProjectConfig,
	files: number,
	lines: number,
): Complexity =>
	(["trivial", "small", "medium"] as const).find(
		(size) =>
			files <= complexity[size].files && lines <= complexity[size].lines,
	) ?? "large";

/** Most specific first: a React file needs React expertise, not just types. */
const pathExpertise: [RegExp, string][] = [
	[/\.(sql|prisma)$/, "database"],
	[/(^|\/)next\.config\.[a-z]+$/, "nextjs"],
	[/\.[jt]sx$/, "react"],
	[
		/\.(controller|module|service|guard|interceptor|resolver|gateway|pipe)\.ts$/,
		"nestjs",
	],
	[/\.(css|scss|sass|less)$/, "css"],
	[/\.[cm]?ts$/, "typescript"],
];
/** The capability a change to this file calls for, judged by its name. */
export function expertiseFor(path: string): string[] {
	if (categorize(path).includes("database-migration")) return ["database"];
	const match = pathExpertise.find(([pattern]) =>
		pattern.test(path.toLowerCase()),
	);
	return match ? [match[1]] : [];
}

/** Categories where a mistake can expose data, lose it or stop a release. */
const criticalCategories: ProtectedCategory[] = [
	"security-control",
	"database-migration",
	"delivery",
	"unverifiable-path",
];
export const isCritical = (path: string) =>
	categorize(path).some((category) => criticalCategories.includes(category));
