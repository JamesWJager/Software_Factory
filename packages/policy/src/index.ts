import type { ProjectConfig } from "../../config/src/index.js";

export {
	agentsSettleConflicts,
	type BranchRule,
	coversMerging,
	mergesInto,
	mergeTarget,
	mergingLevel,
	problemWith,
} from "./merging.js";

export type Operation =
	| "read-source"
	| "edit-files"
	| "run-tests"
	| "propose-tickets"
	| "recommend-approval"
	| "propose-deployment";

export type Role = "planner" | "implementer" | "reviewer" | "release-agent";

// The autonomy level at which each role starts work, and what it may then do.
const roleGrants: Record<Role, { fromLevel: number; operations: Operation[] }> =
	{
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
		config.autonomyLevel >= roleGrants[role].fromLevel
			? [...roleGrants[role].operations]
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
	"database-migration",
	"unverifiable-path",
];
const teamProtected: ProtectedCategory[] = [...baseline, "dependency"];
const protectedCategories: Record<
	ProjectConfig["securityProfile"],
	ProtectedCategory[]
> = {
	sandbox: baseline,
	personal: baseline,
	team: teamProtected,
	enterprise: [...teamProtected, "any-change"],
};

// These lists deliberately over-match: a needless approval is safer than a miss.
const securityWords =
	/^(auth|authn|authz|authenticat\w*|authori[sz]\w*|oauth|login|signin|sso|jwt|rbac|acl|access|roles?|sessions?|tokens?|passwords?|credentials?|secrets?|permissions?|security|polic(y|ies)|approv\w*|(auto)?merg(e|er|ing)|budgets?|spend|spending|quotas?|circuit)$/;
const secretFiles =
	/^(\.env.*|.*\.(env|pem|key|p12|pfx)|id_(rsa|dsa|ecdsa|ed25519))$/;
const deliveryWords =
	/^(deploy\w*|rollbacks?|releases?|dockerfile|terraform|helm|kubernetes)$/;
const deliveryPaths = /(^|\/)k8s\/|\.tf$/;
const migrationWords = /^(migrat(e|ions?)|alembic)$/;
const workflowPaths =
	/^\.(github|circleci|buildkite)\/|(^|\/)(codeowners|\.gitlab-ci\.yml|jenkinsfile|azure-pipelines\.yml|action\.ya?ml)$/;
// Includes the factory's own configuration, registry and GitHub access, which
// define trust.
const factoryPaths =
	/^(teams|adapters\/github|packages\/(config|registry)|vendor\/mattpocock)\/|(^|\/)(agents|skills|\.(factory|agents|claude|codex))\/|(^|\/)(\.mcp\.json|project-config\.schema\.json|(agents?|claude|skill)(\.[^/]+)?\.md)$/;
const dependencyPaths =
	/(^|\/)(package\.json|package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|\.pnpmfile\.c?js|yarn\.lock|\.yarnrc(\.yml)?|bun\.lockb?|deno\.lock|\.npmrc|requirements[^/]*\.txt|requirements\/[^/]+\.txt|pyproject\.toml|setup\.(py|cfg)|poetry\.lock|uv\.lock|pipfile(\.lock)?|[^/]+\.csproj|directory\.packages\.props|packages\.(lock\.json|config)|go\.(mod|sum|work)|cargo\.(toml|lock)|pom\.xml|build\.gradle(\.kts)?|[^/]+\.versions\.toml|gradle\.lockfile|gemfile(\.lock)?|composer\.(json|lock))$/;

/** Every category a path falls into, whether or not the project protects it. */
export function categorize(path: string): ProtectedCategory[] {
	// Fold full-width and similar compatibility characters into plain ones.
	const normalized = path.normalize("NFKC");
	const lower = normalized.toLowerCase();
	const segments = lower.split("/");
	if (
		/[\\\p{Cc}]/u.test(normalized) ||
		segments.some((segment) => ["", ".", ".."].includes(segment))
	)
		return ["unverifiable-path"];
	const file = segments.at(-1) ?? "";
	const words = [
		lower,
		normalized
			.replace(/([a-z0-9])([A-Z])|([A-Z])(?=[A-Z][a-z])/g, "$1$3 $2")
			.toLowerCase(),
	].flatMap((text) => text.split(/[^a-z]+/));
	const hasWord = (pattern: RegExp) => words.some((word) => pattern.test(word));
	const matches: Record<
		Exclude<ProtectedCategory, "unverifiable-path">,
		boolean
	> = {
		"factory-definition": factoryPaths.test(lower),
		workflow: workflowPaths.test(lower),
		"security-control": secretFiles.test(file) || hasWord(securityWords),
		delivery: deliveryPaths.test(lower) || hasWord(deliveryWords),
		dependency: dependencyPaths.test(lower),
		"database-migration": file === "schema.prisma" || hasWord(migrationWords),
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
