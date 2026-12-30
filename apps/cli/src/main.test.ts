import { execFileSync, spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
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
