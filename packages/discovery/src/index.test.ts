import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { discoverRepository } from "./index.js";

const roots: string[] = [];
function fixture(files: Record<string, string>) {
	const root = mkdtempSync(join(tmpdir(), "factory-discovery-"));
	roots.push(root);
	for (const [path, content] of Object.entries(files)) {
		mkdirSync(dirname(join(root, path)), { recursive: true });
		writeFileSync(join(root, path), content);
	}
	return root;
}
afterEach(() => {
	for (const root of roots.splice(0))
		rmSync(root, { recursive: true, force: true });
});

it("discovers a Node project from manifests, scripts and CI without execution", () => {
	const root = fixture({
		"package.json": JSON.stringify({
			packageManager: "pnpm@10.28.2",
			dependencies: { next: "15", react: "19" },
			devDependencies: { typescript: "5", vitest: "4" },
			scripts: { test: "touch SHOULD_NOT_EXIST", build: "next build" },
		}),
		"pnpm-lock.yaml": "",
		".github/workflows/ci.yml": "name: CI",
	});
	expect(discoverRepository(root)).toMatchObject({
		technologies: [
			{ name: "nextjs", evidence: ["package.json"] },
			{ name: "nodejs", evidence: ["package.json"] },
			{ name: "react", evidence: ["package.json"] },
			{ name: "typescript", evidence: ["package.json"] },
			{ name: "vitest", evidence: ["package.json"] },
		],
		packageManagers: [
			{ name: "pnpm", evidence: ["package.json", "pnpm-lock.yaml"] },
		],
		manifests: ["package.json"],
		testCommands: [
			{ directory: ".", command: "pnpm run test", evidence: "package.json" },
		],
		ciWorkflows: [".github/workflows/ci.yml"],
		unknowns: [],
	});
	expect(existsSync(join(root, "SHOULD_NOT_EXIST"))).toBe(false);
});

it("discovers a monorepo with workspace package scripts using the root package manager", () => {
	const root = fixture({
		"package.json": '{"workspaces":["apps/*"],"packageManager":"pnpm@10"}',
		"pnpm-workspace.yaml": "packages: [apps/*]",
		"apps/web/package.json":
			'{"dependencies":{"react":"19"},"scripts":{"test:unit":"vitest"}}',
		"apps/api/package.json":
			'{"dependencies":{"@nestjs/core":"11"},"scripts":{"test":"jest"}}',
		"node_modules/dependency/package.json": '{"dependencies":{"vue":"3"}}',
	});
	const result = discoverRepository(root);
	expect(result.manifests).toEqual([
		"apps/api/package.json",
		"apps/web/package.json",
		"package.json",
	]);
	expect(result.technologies.map((item) => item.name)).toEqual([
		"nestjs",
		"nodejs",
		"react",
	]);
	expect(result.testCommands).toEqual([
		{
			directory: "apps/api",
			command: "pnpm run test",
			evidence: "apps/api/package.json",
		},
		{
			directory: "apps/web",
			command: "pnpm run test:unit",
			evidence: "apps/web/package.json",
		},
	]);
	expect(result.workspaceEvidence).toEqual([
		"package.json",
		"pnpm-workspace.yaml",
	]);
});

it("reports malformed and unrecognized projects without inventing technologies", () => {
	const root = fixture({
		"bad/package.json": "{",
		"custom/package.json": '{"dependencies":{"unrecognized":"1"}}',
	});
	expect(discoverRepository(root).unknowns).toEqual([
		{
			path: "bad/package.json",
			reason: "Invalid or unreadable package manifest",
		},
		{
			path: "custom/package.json",
			reason: "No recognized framework or tooling",
		},
	]);
});

it("recognizes non-Node manifests and CI without loading project code", () => {
	const root = fixture({
		"backend/requirements.txt": "Django==5.2\npytest==8.0\n",
		"backend/pyproject.toml":
			"[project]\nname = 'backend'\n[tool.pytest.ini_options]\n",
		"service/Service.csproj": '<Project Sdk="Microsoft.NET.Sdk.Web"></Project>',
		"worker/go.mod": "module example.org/worker\ngo 1.24",
		".gitlab-ci.yml": "",
	});
	const result = discoverRepository(root);
	expect(result.technologies).toEqual([
		{ name: "aspnet", evidence: ["service/Service.csproj"] },
		{ name: "django", evidence: ["backend/requirements.txt"] },
		{ name: "dotnet", evidence: ["service/Service.csproj"] },
		{ name: "go", evidence: ["worker/go.mod"] },
		{
			name: "pytest",
			evidence: ["backend/pyproject.toml", "backend/requirements.txt"],
		},
		{
			name: "python",
			evidence: ["backend/pyproject.toml", "backend/requirements.txt"],
		},
	]);
	expect(result.ciWorkflows).toEqual([".gitlab-ci.yml"]);
});

it("does not follow symlinked manifests or directories and is deterministic and read-only", () => {
	const root = fixture({ "package.json": '{"dependencies":{"react":"19"}}' });
	const outside = fixture({ "package.json": '{"dependencies":{"vue":"3"}}' });
	symlinkSync(outside, join(root, "external"));
	symlinkSync(join(outside, "package.json"), join(root, "linked.json"));
	const before = readdirSync(root).sort();
	const result = discoverRepository(root);
	expect(result.manifests).toEqual(["package.json"]);
	expect(result).toEqual(discoverRepository(root));
	expect(readdirSync(root).sort()).toEqual(before);
});

it("reports an unknown repository instead of guessing", () => {
	expect(
		discoverRepository(fixture({ "README.md": "hello" })).unknowns,
	).toEqual([{ path: ".", reason: "No recognized manifests" }]);
});

it("reports test commands supported by explicit test tooling and avoids ambiguous Node commands", () => {
	const root = fixture({
		"frontend/package.json": '{"scripts":{"test":"vitest"}}',
		"frontend/yarn.lock": "",
		"frontend/pnpm-lock.yaml": "",
		"python/pyproject.toml": "[tool.pytest.ini_options]\n",
		"dotnet/Tests.csproj":
			'<Project><ItemGroup><PackageReference Include="Microsoft.NET.Test.Sdk" /></ItemGroup></Project>',
	});
	const result = discoverRepository(root);
	expect(result.testCommands).toEqual([
		{
			directory: "dotnet",
			command: "dotnet test Tests.csproj",
			evidence: "dotnet/Tests.csproj",
		},
		{
			directory: "python",
			command: "python -m pytest",
			evidence: "python/pyproject.toml",
		},
	]);
	expect(result.unknowns).toContainEqual({
		path: "frontend/package.json",
		reason: "Ambiguous package manager",
	});
});

it("does not mistake Python project descriptions or .NET XML comments for dependencies", () => {
	const root = fixture({
		"pyproject.toml":
			'[project]\nname = "pytest"\ndescription = "django is not used"\n',
		"App.csproj":
			"<Project><!-- Microsoft.NET.Test.Sdk Microsoft.NET.Sdk.Web --></Project>",
	});
	const result = discoverRepository(root);
	expect(result.technologies.map((item) => item.name)).toEqual([
		"dotnet",
		"python",
	]);
	expect(result.testCommands).toEqual([]);
});

it.each([
	"deno@2.0.0",
	"pnpm@",
])("reports unsupported or malformed manager %s without suggesting npm", (manager) => {
	const root = fixture({
		"package.json": JSON.stringify({
			packageManager: manager,
			scripts: { test: "anything" },
		}),
	});
	const result = discoverRepository(root);
	expect(result.testCommands).toEqual([]);
	expect(result.unknowns).toContainEqual({
		path: "package.json",
		reason: "Unsupported or invalid package manager",
	});
});

it("does not treat arbitrary workspace values as workspace evidence", () => {
	const result = discoverRepository(
		fixture({ "package.json": '{"workspaces":true}' }),
	);
	expect(result.workspaceEvidence).toEqual([]);
	expect(result.unknowns).toContainEqual({
		path: "package.json",
		reason: "Invalid or unreadable package manifest",
	});
});

it("handles large whitespace-only Python manifests without pathological scanning", () => {
	const result = discoverRepository(
		fixture({ "requirements.txt": "\n".repeat(100000) }),
	);
	expect(result.technologies.map((item) => item.name)).toEqual(["python"]);
}, 1000);

it("ends Python dependency arrays before unrelated fields following trailing comments", () => {
	const root = fixture({
		"pyproject.toml":
			'[project] # project metadata\ndependencies = [\n "django>=5",\n] # end\ndescription = "pytest"\n',
	});
	expect(
		discoverRepository(root).technologies.map((item) => item.name),
	).toEqual(["django", "python"]);
});

it("reports an unterminated XML comment as unreadable without quadratic scanning", () => {
	const result = discoverRepository(
		fixture({ "App.csproj": "<!--".repeat(10000) }),
	);
	expect(result.unknowns).toContainEqual({
		path: "App.csproj",
		reason: "Unreadable manifest",
	});
}, 1000);

it("recognizes valid spacing around .NET XML attributes", () => {
	const result = discoverRepository(
		fixture({
			"Test.csproj":
				'<Project Sdk = "Microsoft.NET.Sdk.Web"><ItemGroup><PackageReference Include = "Microsoft.NET.Test.Sdk" /></ItemGroup></Project>',
		}),
	);
	expect(result.technologies.map((item) => item.name)).toEqual([
		"aspnet",
		"dotnet",
	]);
	expect(result.testCommands).toContainEqual({
		directory: ".",
		command: "dotnet test Test.csproj",
		evidence: "Test.csproj",
	});
});
