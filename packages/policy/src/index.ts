import type { ProjectConfig } from "../../config/src/index.js";

export type Operation =
	| "read-source"
	| "edit-files"
	| "run-tests"
	| "propose-tickets"
	| "recommend-approval"
	| "propose-deployment";

export type Role = "planner" | "implementer" | "reviewer" | "release-agent";

// The autonomy level at which each role starts work, and what it may then do.
const roles: Record<Role, { fromLevel: number; operations: Operation[] }> = {
	planner: { fromLevel: 1, operations: ["read-source", "propose-tickets"] },
	implementer: {
		fromLevel: 2,
		operations: ["read-source", "edit-files", "run-tests", "propose-tickets"],
	},
	reviewer: {
		fromLevel: 3,
		operations: [
			"read-source",
			"run-tests",
			"propose-tickets",
			"recommend-approval",
		],
	},
	// Project configuration cannot select level 5 in the MVP.
	"release-agent": {
		fromLevel: 5,
		operations: [
			"read-source",
			"run-tests",
			"propose-tickets",
			"propose-deployment",
		],
	},
};

/** `config` must come from the trusted revision, never from the proposed change. */
export function effectivePermissions(
	config: ProjectConfig,
): Record<Role, Operation[]> {
	const granted = (role: Role) =>
		config.autonomyLevel >= roles[role].fromLevel
			? [...roles[role].operations]
			: [];
	return {
		planner: granted("planner"),
		implementer: granted("implementer"),
		reviewer: granted("reviewer"),
		"release-agent": granted("release-agent"),
	};
}

export type Authorization =
	| { allowed: true }
	| {
			allowed: false;
			reason: "unknown-role" | "role-not-enabled" | "operation-not-granted";
	  };

/** Accepts untrusted role and operation names. Anything not granted is denied. */
export function authorize(
	config: ProjectConfig,
	role: string,
	operation: string,
): Authorization {
	const granted = new Map<string, string[]>(
		Object.entries(effectivePermissions(config)),
	).get(role);
	if (!granted) return { allowed: false, reason: "unknown-role" };
	if (!granted.length) return { allowed: false, reason: "role-not-enabled" };
	return granted.includes(operation)
		? { allowed: true }
		: { allowed: false, reason: "operation-not-granted" };
}

export type ProtectedCategory =
	| "factory-definition"
	| "workflow"
	| "security-control"
	| "delivery"
	| "dependency"
	| "database-migration"
	| "any-change"
	| "unverifiable-path";

const baseline: ProtectedCategory[] = [
	"factory-definition",
	"workflow",
	"security-control",
	"delivery",
	"unverifiable-path",
];
const protectedCategories: Record<
	ProjectConfig["securityProfile"],
	ProtectedCategory[]
> = {
	sandbox: baseline,
	personal: baseline,
	team: [...baseline, "dependency", "database-migration"],
	enterprise: [...baseline, "dependency", "database-migration", "any-change"],
};

const securityWords =
	/^(auth|authn|authz|authentication|authorization|oauth|login|credentials?|secrets?|permissions?|security|polic(y|ies)|approvals?|merge|budgets?)$/;
const deliveryWords = /^(deploy|deployments?|rollbacks?)$/;
const migrationWords = /^(migrate|migrations?)$/;
const dependencyFiles =
	/^(package\.json|package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|yarn\.lock|bun\.lockb?|\.npmrc|requirements.*\.txt|pyproject\.toml|poetry\.lock|uv\.lock|pipfile(\.lock)?|.*\.csproj|directory\.packages\.props|packages\.lock\.json|go\.(mod|sum)|cargo\.(toml|lock)|pom\.xml|build\.gradle(\.kts)?|gradle\.lockfile|gemfile(\.lock)?|composer\.(json|lock))$/;

function categorize(path: string): ProtectedCategory[] {
	const segments = path.toLowerCase().split("/");
	if (
		/[\\\p{Cc}]/u.test(path) ||
		segments.some((segment) => ["", ".", ".."].includes(segment))
	)
		return ["unverifiable-path"];
	const file = segments.at(-1) ?? "";
	const words = path
		.replace(/([a-z0-9])([A-Z])|([A-Z])(?=[A-Z][a-z])/g, "$1$3 $2")
		.toLowerCase()
		.split(/[^a-z0-9]+/);
	const matches: Record<
		Exclude<ProtectedCategory, "unverifiable-path">,
		boolean
	> = {
		"factory-definition":
			/^(agents|skills|teams)$/.test(segments[0] ?? "") ||
			segments.some((s) => /^\.(factory|agents|claude|codex)$/.test(s)) ||
			/^(agents?|claude|skill)\.md$/.test(file),
		workflow: segments[0] === ".github" || file === "codeowners",
		"security-control":
			file.startsWith(".env") || words.some((w) => securityWords.test(w)),
		delivery: words.some((w) => deliveryWords.test(w)),
		dependency: dependencyFiles.test(file),
		"database-migration": words.some((w) => migrationWords.test(w)),
		"any-change": true,
	};
	return (Object.keys(matches) as (keyof typeof matches)[]).filter(
		(category) => matches[category],
	);
}

/** The categories of change that need human approval under the project's profile. */
export function approvalCategories(config: ProjectConfig): ProtectedCategory[] {
	return [...protectedCategories[config.securityProfile]];
}

/**
 * Reports which changed paths need human approval, whatever the autonomy level.
 * Pass every path in the diff, including both sides of a rename. Matching uses
 * names only, so a clean result never proves that a change is harmless.
 */
export function assessChange(config: ProjectConfig, paths: string[]) {
	if (!paths.length) throw Error("No changed paths");
	const applicable = approvalCategories(config);
	const reasons = paths.flatMap((path) =>
		categorize(path)
			.filter((category) => applicable.includes(category))
			.map((category) => ({ path, category })),
	);
	return { approvalRequired: reasons.length > 0, reasons };
}
