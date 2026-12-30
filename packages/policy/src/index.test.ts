import { expect, it } from "vitest";
import { parseProjectConfig } from "../../config/src/index.js";
import { assessChange, authorize, effectivePermissions } from "./index.js";

const project = (yaml: string) => parseProjectConfig(yaml);

it("grants only planning operations to a project using the defaults", () => {
	expect(effectivePermissions(project("{}"))).toEqual({
		planner: ["read-source", "propose-tickets"],
		implementer: [],
		reviewer: [],
		"release-agent": [],
	});
});

it("adds implementation at level 2", () => {
	expect(effectivePermissions(project("autonomyLevel: 2"))).toEqual({
		planner: ["read-source", "propose-tickets"],
		implementer: ["read-source", "edit-files", "run-tests", "propose-tickets"],
		reviewer: [],
		"release-agent": [],
	});
});

it("adds independent review at level 3 and still withholds release work", () => {
	expect(effectivePermissions(project("autonomyLevel: 3"))).toEqual({
		planner: ["read-source", "propose-tickets"],
		implementer: ["read-source", "edit-files", "run-tests", "propose-tickets"],
		reviewer: [
			"read-source",
			"run-tests",
			"propose-tickets",
			"recommend-approval",
		],
		"release-agent": [],
	});
});

it("allows an operation the project grants to the role", () => {
	expect(
		authorize(project("autonomyLevel: 2"), "implementer", "edit-files"),
	).toEqual({ allowed: true });
});

it.each([
	["a role above the autonomy level", "implementer", "edit-files"],
	["release work", "release-agent", "propose-deployment"],
	["an operation outside the role", "planner", "edit-files"],
	["a privileged operation", "planner", "merge"],
	["an unknown role", "administrator", "read-source"],
	["an inherited property name", "constructor", "read-source"],
	["a prototype name", "__proto__", "read-source"],
	["an inexact role name", "Planner", "read-source"],
	["empty input", "", ""],
])("denies %s", (_case, role, operation) => {
	expect(authorize(project("{}"), role, operation)).toMatchObject({
		allowed: false,
	});
});

it("denies agents every privileged write at the highest configurable level", () => {
	const config = project("autonomyLevel: 3");
	for (const role of ["planner", "implementer", "reviewer", "release-agent"])
		for (const operation of ["approve", "merge", "deploy", "push"])
			expect(authorize(config, role, operation).allowed).toBe(false);
});

it("explains whether the role or the operation caused a denial", () => {
	const config = project("autonomyLevel: 2");
	expect(authorize(config, "reviewer", "run-tests")).toEqual({
		allowed: false,
		reason: "role-not-enabled",
	});
	expect(authorize(config, "implementer", "recommend-approval")).toEqual({
		allowed: false,
		reason: "operation-not-granted",
	});
	expect(authorize(config, "administrator", "run-tests")).toEqual({
		allowed: false,
		reason: "unknown-role",
	});
});

const profiles = ["sandbox", "personal", "team", "enterprise"];

it.each([
	[".factory/config.yml", "factory-definition"],
	["agents/react/AGENT.md", "factory-definition"],
	["skills/bundles.yml", "factory-definition"],
	["teams/fullstack-typescript/team.yml", "factory-definition"],
	[".claude/settings.json", "factory-definition"],
	["packages/web/CLAUDE.md", "factory-definition"],
	["packages/web/agents.md", "factory-definition"],
	[".github/workflows/ci.yml", "workflow"],
	["docs/CODEOWNERS", "workflow"],
	["src/auth/login.ts", "security-control"],
	["src/userPermissions.ts", "security-control"],
	["src/HTTPCredentials.ts", "security-control"],
	["src/approval-gate.ts", "security-control"],
	["src/budget.ts", "security-control"],
	[".env.production", "security-control"],
	["scripts/deploy.sh", "delivery"],
	["alembic/versions/1.py", "database-migration"],
	["prisma/schema.prisma", "database-migration"],
	["db/migrations/001_users.sql", "database-migration"],
	["adapters/github/src/http.ts", "factory-definition"],
	["packages/config/src/index.ts", "factory-definition"],
	["packages/registry/src/index.ts", "factory-definition"],
	["schemas/project-config.schema.json", "factory-definition"],
	["vendor/mattpocock/provenance.json", "factory-definition"],
	[".mcp.json", "factory-definition"],
	["CLAUDE.local.md", "factory-definition"],
	["AGENTS.override.md", "factory-definition"],
	["packages/web/skills/x/run.sh", "factory-definition"],
	[".gitlab-ci.yml", "workflow"],
	[".circleci/config.yml", "workflow"],
	["Jenkinsfile", "workflow"],
	["tools/action.yml", "workflow"],
	["src/authenticate.ts", "security-control"],
	["src/authorizer.ts", "security-control"],
	["src/approve.ts", "security-control"],
	["src/automerge.ts", "security-control"],
	["src/merger.ts", "security-control"],
	["src/oauth2.ts", "security-control"],
	["src/OAuth2Client.ts", "security-control"],
	["src/auth0.ts", "security-control"],
	["src/session.ts", "security-control"],
	["src/jwt.ts", "security-control"],
	["src/password.ts", "security-control"],
	["src/sso.ts", "security-control"],
	["src/signin.ts", "security-control"],
	["src/roles.ts", "security-control"],
	["src/rbac.ts", "security-control"],
	["src/access-control.ts", "security-control"],
	["certs/server.pem", "security-control"],
	["id_rsa", "security-control"],
	["config/production.env", "security-control"],
	["src/spending.ts", "security-control"],
	["src/circuit-breaker.ts", "security-control"],
	["src/ａuth.ts", "security-control"],
	["src/deployer.ts", "delivery"],
	["src/release.ts", "delivery"],
	["Dockerfile", "delivery"],
	["infra/main.tf", "delivery"],
	["k8s/service.yaml", "delivery"],
	["helm/values.yaml", "delivery"],
	["src/rollback/index.ts", "delivery"],
])("requires human approval for %s under every profile and level", (path, category) => {
	for (const profile of profiles)
		for (const level of [1, 2, 3])
			expect(
				assessChange(
					project(`{securityProfile: ${profile}, autonomyLevel: ${level}}`),
					["src/button.ts", path],
				),
			).toMatchObject({
				approvalRequired: true,
				reasons: expect.arrayContaining([{ path, category }]),
			});
});

it.each([
	["package.json", "dependency"],
	["apps/web/pnpm-lock.yaml", "dependency"],
	["requirements-dev.txt", "dependency"],
	["src/Api.csproj", "dependency"],
	[".pnpmfile.cjs", "dependency"],
	[".yarnrc.yml", "dependency"],
	["requirements/base.txt", "dependency"],
	["gradle/libs.versions.toml", "dependency"],
	["deno.lock", "dependency"],
	["setup.py", "dependency"],
	["go.work", "dependency"],
	["packages.config", "dependency"],
])("protects %s from the team profile upwards", (path, category) => {
	const required = profiles.map(
		(profile) =>
			assessChange(project(`securityProfile: ${profile}`), [path])
				.approvalRequired,
	);
	expect(required).toEqual([false, false, true, true]);
	expect(assessChange(project("{}"), [path]).reasons).toEqual([
		{ path, category },
	]);
});

it("requires approval for ordinary changes only under the enterprise profile", () => {
	const paths = ["src/button.ts", "src/author.ts"]; // Not authorization.
	for (const profile of ["sandbox", "personal", "team"])
		expect(assessChange(project(`securityProfile: ${profile}`), paths)).toEqual(
			{ approvalRequired: false, reasons: [] },
		);
	expect(assessChange(project("securityProfile: enterprise"), paths)).toEqual({
		approvalRequired: true,
		reasons: [
			{ path: "src/button.ts", category: "any-change" },
			{ path: "src/author.ts", category: "any-change" },
		],
	});
});

it.each([
	"",
	"/etc/passwd",
	"../outside.ts",
	"src/./a.ts",
	"src//a.ts",
	"src\\a.ts",
	"src/a\n.ts",
])("requires approval when it cannot interpret the path %j", (path) => {
	expect(assessChange(project("securityProfile: sandbox"), [path])).toEqual({
		approvalRequired: true,
		reasons: [{ path, category: "unverifiable-path" }],
	});
});

it("refuses to assess a change without any paths", () => {
	expect(() => assessChange(project("{}"), [])).toThrow("No changed paths");
});
