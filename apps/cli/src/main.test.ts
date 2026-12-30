import { execFileSync, spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";

let workspace: string;
let cli: string;
beforeAll(() => {
	mkdirSync(".scratch", { recursive: true });
	workspace = mkdtempSync(resolve(".scratch/cli-"));
	const output = join(workspace, "compiled");
	execFileSync(process.execPath, [
		resolve("node_modules/typescript/bin/tsc"),
		"-p",
		resolve("tsconfig.json"),
		"--outDir",
		output,
	]);
	cli = join(output, "apps/cli/src/main.js");
}, 20000);

afterAll(() => {
	if (workspace) rmSync(workspace, { recursive: true, force: true });
});

it("validates good YAML and fails closed on invalid YAML through the built CLI", () => {
	const file = join(workspace, "config.yml");
	writeFileSync(file, "{}");
	const valid = spawnSync(process.execPath, [cli, "config-validate", file], {
		encoding: "utf8",
	});
	expect(valid.status).toBe(0);
	expect(valid.stdout).toContain("Validated project configuration");
	writeFileSync(file, "credentials: {providerSecret: sk-ant-synthetic}");
	const invalid = spawnSync(process.execPath, [cli, "config-validate", file], {
		encoding: "utf8",
	});
	expect(invalid.status).toBe(1);
	expect(invalid.stderr).toContain("Invalid project configuration");
	expect(invalid.stderr).not.toContain("sk-ant");
});

it("discovers a disposable repository without running its test script", () => {
	const repo = join(workspace, "consumer");
	mkdirSync(repo);
	writeFileSync(
		join(repo, "package.json"),
		'{"dependencies":{"react":"19"},"scripts":{"test":"touch unexpected"}}',
	);
	const result = spawnSync(process.execPath, [cli, "discover", repo], {
		encoding: "utf8",
		cwd: repo,
	});
	expect(result.status).toBe(0);
	expect(JSON.parse(result.stdout)).toMatchObject({
		technologies: [
			{ name: "nodejs", evidence: ["package.json"] },
			{ name: "react", evidence: ["package.json"] },
		],
		testCommands: [
			{ directory: ".", command: "npm run test", evidence: "package.json" },
		],
	});
	expect(existsSync(join(repo, "unexpected"))).toBe(false);
});

it("validates and inspects the pinned factory registry through the built CLI", () => {
	const valid = spawnSync(process.execPath, [cli, "validate"], {
		encoding: "utf8",
	});
	expect(valid.status).toBe(0);
	expect(valid.stdout).toContain("Validated 12 agents and 18 skills");
	const invalid = spawnSync(process.execPath, [cli, "inspect", "unknown"], {
		encoding: "utf8",
	});
	expect(invalid.status).toBe(1);
	expect(invalid.stderr).toContain("Unknown agent");
});

it("inspects a specialist with its inherited expertise resolved", () => {
	const result = spawnSync(process.execPath, [cli, "inspect", "nextjs"], {
		encoding: "utf8",
	});
	expect(result.status).toBe(0);
	expect(JSON.parse(result.stdout)).toMatchObject({
		extends: ["react"],
		capabilities: ["react", "nextjs"],
		skills: ["codebase-design", "tdd", "code-review", "implement"],
	});
});

it("explains the effective permissions of a project configuration", () => {
	const file = join(workspace, "policy.yml");
	writeFileSync(file, "{securityProfile: personal, autonomyLevel: 2}");
	const result = spawnSync(process.execPath, [cli, "permissions", file], {
		encoding: "utf8",
	});
	expect(result.status).toBe(0);
	expect(JSON.parse(result.stdout)).toEqual({
		securityProfile: "personal",
		autonomyLevel: 2,
		permissions: {
			planner: ["read-source", "propose-tickets"],
			implementer: [
				"read-source",
				"edit-files",
				"run-tests",
				"propose-tickets",
			],
			reviewer: [],
			"release-agent": [],
		},
		humanApproval: [
			"factory-definition",
			"workflow",
			"security-control",
			"delivery",
			"database-migration",
			"unverifiable-path",
		],
	});
});

it.each([
	["invalid", "autonomyLevel: 4"],
	["missing", undefined],
])("prints no permissions for an %s configuration", (name, source) => {
	const file = join(workspace, `${name}-policy.yml`);
	if (source) writeFileSync(file, source);
	const result = spawnSync(process.execPath, [cli, "permissions", file], {
		encoding: "utf8",
	});
	expect(result.status).toBe(1);
	expect(result.stdout).toBe("");
	expect(result.stderr).not.toContain("Usage");
});

it("prints the team a project resolves to from outside the factory", () => {
	const project = join(workspace, "team-project");
	mkdirSync(join(project, ".factory"), { recursive: true });
	const file = join(project, ".factory/config.yml");
	const run = () =>
		spawnSync(process.execPath, [cli, "team"], {
			encoding: "utf8",
			cwd: project,
		});
	writeFileSync(file, "disabledAgents: [css]");
	const resolved = run();
	expect(resolved.status).toBe(0);
	expect(JSON.parse(resolved.stdout).agents).toHaveLength(11);
	writeFileSync(file, "disabledAgents: [security]");
	const refused = run();
	expect(refused.status).toBe(1);
	expect(refused.stdout).toBe("");
	expect(refused.stderr).toContain("Cannot disable required agent: security");
});

it("previews an installation without writing to the project", () => {
	const project = join(workspace, "plan-project");
	mkdirSync(project);
	const choices = join(workspace, "choices.yml");
	writeFileSync(choices, "autonomyLevel: 2");
	const run = (...args: string[]) =>
		spawnSync(process.execPath, [cli, "plan", project, ...args], {
			encoding: "utf8",
		});
	const preview = run("--config", choices);
	expect(preview.status).toBe(0);
	expect(preview.stdout).toContain("Mode: new");
	expect(preview.stdout).toContain("create    .factory/config.yml (project)");
	const json = run("--config", choices, "--json");
	expect(preview.stdout).toContain(JSON.parse(json.stdout).digest);
	expect(readdirSync(project)).toEqual([]);
	mkdirSync(join(project, ".factory"));
	writeFileSync(join(project, ".factory/factory.lock"), "theirs");
	const conflicted = run("--json");
	expect(conflicted.status).toBe(2);
	expect(JSON.parse(conflicted.stdout).conflicts).toEqual([
		".factory/factory.lock",
	]);
	expect(run("--unknown").status).toBe(1);
});

function setupProject(name: string) {
	const project = join(workspace, name);
	mkdirSync(project);
	writeFileSync(
		join(project, "package.json"),
		'{"dependencies":{"react":"19"}}',
	);
	const run = (args: string[], input = "") =>
		spawnSync(process.execPath, [cli, ...args], {
			encoding: "utf8",
			cwd: project,
			input,
		});
	return { project, run };
}
const digestOf = (output: string) => /^Plan ([a-f0-9]{64})$/m.exec(output)?.[1];

it("sets a project up without prompts once its exact plan is approved", () => {
	const { project, run } = setupProject("setup-flags");
	const flags = ["--autonomy-level", "2", "--provider-secret", "CLAUDE_KEY"];
	const proposed = run(["setup", ...flags]);
	expect(proposed.status).toBe(3);
	expect(proposed.stdout).toContain("Nothing was written");
	expect(readdirSync(project)).toEqual(["package.json"]);
	const digest = digestOf(proposed.stdout) ?? "";
	expect(digestOf(run(["plan", ...flags]).stdout)).toBe(digest);
	const changed = run(["setup", "--autonomy-level", "3", "--approve", digest]);
	expect(changed.status).toBe(1);
	expect(changed.stderr).toContain("Approval does not match");
	expect(readdirSync(project)).toEqual(["package.json"]);
	expect(run(["setup", ...flags, "--approve", digest]).status).toBe(0);
	expect(readdirSync(join(project, ".factory")).sort()).toEqual([
		"config.yml",
		"factory.lock",
		"installation.json",
	]);
	expect(run(["team"]).status).toBe(0);
});

it("asks the same choices interactively and writes only after a yes", () => {
	const { project, run } = setupProject("setup-interactive");
	const answers = "\n\n2\n\n\n\n\nCLAUDE_KEY\n\n";
	const flags = ["--autonomy-level", "2", "--provider-secret", "CLAUDE_KEY"];
	const supplied = digestOf(run(["plan", ...flags]).stdout);
	const refused = run(["setup", "--interactive"], `${answers}no\n`);
	expect(digestOf(refused.stdout)).toBe(supplied);
	expect(refused.status).toBe(3);
	expect(refused.stdout).toContain("Nothing was written");
	const abandoned = run(["setup", "--interactive"], answers);
	expect(abandoned.status).toBe(1);
	expect(abandoned.stderr).toContain("Nothing was written");
	expect(readdirSync(project)).toEqual(["package.json"]);
	expect(run(["setup", "--interactive"], `${answers}yes\n`).status).toBe(0);
	expect(existsSync(join(project, ".factory/installation.json"))).toBe(true);
});

it("treats a typed no as final, whatever else was passed", () => {
	const { project, run } = setupProject("setup-no");
	const digest = digestOf(run(["plan"]).stdout) ?? "";
	const both = run(["setup", "--interactive", "--approve", digest], "\nno\n");
	expect(both.status).toBe(1);
	expect(both.stderr).toContain("either --interactive or --approve");
	expect(readdirSync(project)).toEqual(["package.json"]);
});

it("shows the project and its team before asking anything", () => {
	const { run } = setupProject("setup-review");
	const { stdout } = run(["setup", "--interactive"]);
	const intro = stdout.slice(0, stdout.indexOf("Team ["));
	expect(intro).toContain("Mode: existing");
	expect(intro).toContain("Detected: nodejs, react");
	expect(intro).toContain("Always included: reviewer, security");
	expect(intro).toContain("Left out: typescript, nextjs, nestjs");
});

it("asks nothing when the owner already wrote the configuration", () => {
	const { project, run } = setupProject("setup-owner");
	mkdirSync(join(project, ".factory"));
	writeFileSync(join(project, ".factory/config.yml"), "autonomyLevel: 3");
	const result = run(["setup", "--interactive"], "yes\n");
	expect(result.status).toBe(0);
	expect(result.stdout).toContain("Edit .factory/config.yml to change");
	expect(result.stdout).not.toContain("Autonomy level (");
	const changed = run(["setup", "--autonomy-level", "2"]);
	expect(changed.status).toBe(2);
	expect(changed.stdout).toContain("Edit it to change your choices");
});

it.each([
	["plan", "--approve"],
	["plan", "--interactive"],
	["setup", "--json"],
])("rejects an option %s does not use: %s", (command, option) => {
	const { run } = setupProject(`option-${command}${option}`);
	expect(run([command, option, "x"]).status).toBe(1);
});

it("refuses a mode that does not fit the project", () => {
	const { run } = setupProject("setup-mode");
	expect(run(["plan", "--mode", "existing"]).status).toBe(0);
	const wrong = run(["setup", "--mode", "new"]);
	expect(wrong.status).toBe(1);
	expect(wrong.stderr).toContain("this project is existing");
});

it("diagnoses and removes an installation through the built CLI", () => {
	const { project, run } = setupProject("lifecycle");
	const missing = run(["doctor"]);
	expect(missing.status).toBe(1);
	expect(missing.stdout).toContain("failed   installation: Not installed");
	run(["setup", "--approve", digestOf(run(["setup"]).stdout) ?? ""]);
	const healthy = run(["doctor", "--json"]);
	expect(healthy.status).toBe(0);
	expect(JSON.parse(healthy.stdout)).toContainEqual(
		expect.objectContaining({ check: "team", status: "ok" }),
	);
	const proposed = run(["uninstall"]);
	expect(proposed.status).toBe(3);
	expect(existsSync(join(project, ".factory/factory.lock"))).toBe(true);
	const digest = digestOf(proposed.stdout) ?? "";
	expect(run(["uninstall", "--approve", digest]).status).toBe(0);
	expect(readdirSync(project)).toEqual(["package.json"]);
});
