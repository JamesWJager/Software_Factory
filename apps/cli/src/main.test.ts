import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

import {
	earlierProject,
	twoVersions,
	write,
} from "../../../tests/support/upgrade-world.js";

// Each test starts whole processes, which take longer on a busy machine.
vi.setConfig({ testTimeout: 20_000 });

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

/** Runs the built CLI, several at a time so the suite stays quick. */
function start(
	args: string[],
	{ cwd = process.cwd(), input = "", token = "" } = {},
	nodeOptions: string[] = [],
	program = cli,
) {
	return new Promise<{ status: number; stdout: string; stderr: string }>(
		(done) => {
			const child = execFile(
				process.execPath,
				[...nodeOptions, program, ...args],
				{
					cwd,
					encoding: "utf8",
					env: { ...process.env, GITHUB_TOKEN: token },
				},
				(_error, stdout, stderr) =>
					done({
						status: child.exitCode ?? -1,
						stdout,
						stderr,
					}),
			);
			child.stdin?.end(input);
		},
	);
}

afterAll(() => {
	if (workspace) rmSync(workspace, { recursive: true, force: true });
});

it.concurrent("validates good YAML and fails closed on invalid YAML through the built CLI", async () => {
	const file = join(workspace, "config.yml");
	writeFileSync(file, "{}");
	const valid = await start(["config-validate", file]);
	expect(valid.status).toBe(0);
	expect(valid.stdout).toContain("Validated project configuration");
	writeFileSync(file, "credentials: {providerSecret: sk-ant-synthetic}");
	const invalid = await start(["config-validate", file]);
	expect(invalid.status).toBe(1);
	expect(invalid.stderr).toContain("Invalid project configuration");
	expect(invalid.stderr).not.toContain("sk-ant");
});

it.concurrent("loads what draws the guide for nothing that runs on GitHub Actions", async () => {
	const refuse = `data:text/javascript,${encodeURIComponent(
		'import { registerHooks } from "node:module"; registerHooks({ resolve(name, context, next) { if (name.startsWith("@clack/")) throw Error("loaded " + name); return next(name, context); } });',
	)}`;
	const options = ["--import", refuse];
	const actions = join(dirname(cli), "../../actions/src/main.js");
	for (const [args, program] of [
		[["validate"], cli],
		[["provider-version"], actions],
	] as const) {
		const { status, stderr } = await start([...args], {}, options, program);
		expect(stderr).toBe("");
		expect(status).toBe(0);
	}
	// The check can fail.
	const screen = join(dirname(cli), "guide/screen.js");
	expect((await start([], {}, options, screen)).stderr).toContain("loaded");
});

it.concurrent("discovers a disposable repository without running its test script", async () => {
	const repo = join(workspace, "consumer");
	mkdirSync(repo);
	writeFileSync(
		join(repo, "package.json"),
		'{"dependencies":{"react":"19"},"scripts":{"test":"touch unexpected"}}',
	);
	const result = await start(["discover", repo], { cwd: repo });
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

it.concurrent("validates and inspects the pinned factory registry through the built CLI", async () => {
	const valid = await start(["validate"]);
	expect(valid.status).toBe(0);
	expect(valid.stdout).toContain("Validated 12 agents and 18 skills");
	const invalid = await start(["inspect", "unknown"]);
	expect(invalid.status).toBe(1);
	expect(invalid.stderr).toContain("Unknown agent");
});

it.concurrent("inspects a specialist with its inherited expertise resolved", async () => {
	const result = await start(["inspect", "nextjs"]);
	expect(result.status).toBe(0);
	expect(JSON.parse(result.stdout)).toMatchObject({
		extends: ["react"],
		capabilities: ["react", "nextjs"],
		skills: ["codebase-design", "tdd", "code-review", "implement"],
	});
});

it.concurrent("explains the effective permissions of a project configuration", async () => {
	const file = join(workspace, "policy.yml");
	writeFileSync(file, "{securityProfile: personal, autonomyLevel: 2}");
	const result = await start(["permissions", file]);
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

it.concurrent("shows which Apps may pass on an authorization", async () => {
	const file = join(workspace, "via-apps.yml");
	writeFileSync(file, "authorization: {viaApps: [33]}");
	const { stdout } = await start(["permissions", file]);
	expect(JSON.parse(stdout)).toMatchObject({
		authorization: { viaApps: [33] },
	});
});

it.concurrent.each([
	["invalid", "autonomyLevel: 5"],
	["missing", undefined],
])("prints no permissions for an %s configuration", async (name, source) => {
	const file = join(workspace, `${name}-policy.yml`);
	if (source) writeFileSync(file, source);
	const result = await start(["permissions", file]);
	expect(result.status).toBe(1);
	expect(result.stdout).toBe("");
	expect(result.stderr).not.toContain("Usage");
});

it.concurrent("prints the team a project resolves to from outside the factory", async () => {
	const project = join(workspace, "team-project");
	mkdirSync(join(project, ".factory"), { recursive: true });
	const file = join(project, ".factory/config.yml");
	const run = () => start(["team"], { cwd: project });
	writeFileSync(file, "disabledAgents: [css]");
	const resolved = await run();
	expect(resolved.status).toBe(0);
	expect(JSON.parse(resolved.stdout).agents).toHaveLength(11);
	writeFileSync(file, "disabledAgents: [security]");
	const refused = await run();
	expect(refused.status).toBe(1);
	expect(refused.stdout).toBe("");
	expect(refused.stderr).toContain("Cannot disable required agent: security");
});

it.concurrent("previews an installation without writing to the project", async () => {
	const project = join(workspace, "plan-project");
	mkdirSync(project);
	const choices = join(workspace, "choices.yml");
	writeFileSync(choices, "autonomyLevel: 2");
	const run = (...args: string[]) => start(["plan", project, ...args]);
	const preview = await run("--config", choices);
	expect(preview.status).toBe(0);
	expect(preview.stdout).toContain("Mode: new");
	expect(preview.stdout).toContain("create    .factory/config.yml (project)");
	const json = await run("--config", choices, "--json");
	expect(preview.stdout).toContain(JSON.parse(json.stdout).digest);
	expect(readdirSync(project)).toEqual([]);
	mkdirSync(join(project, ".factory"));
	writeFileSync(join(project, ".factory/factory.lock"), "theirs");
	const conflicted = await run("--json");
	expect(conflicted.status).toBe(2);
	expect(JSON.parse(conflicted.stdout).conflicts).toEqual([
		".factory/factory.lock",
	]);
	expect((await run("--unknown")).status).toBe(1);
});

function setupProject(name: string) {
	const project = join(workspace, name);
	mkdirSync(project);
	writeFileSync(
		join(project, "package.json"),
		'{"dependencies":{"react":"19"}}',
	);
	const run = (args: string[], input = "") =>
		start([...args], { cwd: project, input });
	return { project, run };
}
const digestOf = (output: string) => /^Plan ([a-f0-9]{64})$/m.exec(output)?.[1];

it.concurrent("sets a project up without prompts once its exact plan is approved", async () => {
	const { project, run } = setupProject("setup-flags");
	const flags = ["--autonomy-level", "2", "--provider-secret", "CLAUDE_KEY"];
	const proposed = await run(["setup", ...flags]);
	expect(proposed.status).toBe(3);
	expect(proposed.stdout).toContain("Nothing was written");
	expect(readdirSync(project)).toEqual(["package.json"]);
	const digest = digestOf(proposed.stdout) ?? "";
	expect(digestOf((await run(["plan", ...flags])).stdout)).toBe(digest);
	const changed = await run([
		"setup",
		"--autonomy-level",
		"3",
		"--approve",
		digest,
	]);
	expect(changed.status).toBe(1);
	expect(changed.stderr).toContain("Approval does not match");
	expect(readdirSync(project)).toEqual(["package.json"]);
	expect((await run(["setup", ...flags, "--approve", digest])).status).toBe(0);
	expect(readdirSync(join(project, ".factory")).sort()).toEqual([
		"config.yml",
		"factory.lock",
		"installation.json",
	]);
	expect((await run(["team"])).status).toBe(0);
});

it.concurrent("asks the same choices interactively and writes only after a yes", async () => {
	const { project, run } = setupProject("setup-interactive");
	const answers = "\n\n2\n\n\n\n\n\n\n\n\nCLAUDE_KEY\n\n\n\n\n";
	const flags = ["--autonomy-level", "2", "--provider-secret", "CLAUDE_KEY"];
	const supplied = digestOf((await run(["plan", ...flags])).stdout);
	const refused = await run(["setup", "--interactive"], `${answers}no\n`);
	expect(digestOf(refused.stdout)).toBe(supplied);
	expect(refused.status).toBe(3);
	expect(refused.stdout).toContain("Nothing was written");
	const abandoned = await run(["setup", "--interactive"], answers);
	expect(abandoned.status).toBe(1);
	expect(abandoned.stderr).toContain("Nothing was written");
	expect(readdirSync(project)).toEqual(["package.json"]);
	expect(
		(await run(["setup", "--interactive"], `${answers}yes\n`)).status,
	).toBe(0);
	expect(existsSync(join(project, ".factory/installation.json"))).toBe(true);
});

it.concurrent("treats a typed no as final, whatever else was passed", async () => {
	const { project, run } = setupProject("setup-no");
	const digest = digestOf((await run(["plan"])).stdout) ?? "";
	const both = await run(
		["setup", "--interactive", "--approve", digest],
		"\nno\n",
	);
	expect(both.status).toBe(1);
	expect(both.stderr).toContain("either --interactive or --approve");
	expect(readdirSync(project)).toEqual(["package.json"]);
});

it.concurrent("shows the project and its team before asking anything", async () => {
	const { run } = setupProject("setup-review");
	const { stdout } = await run(["setup", "--interactive"]);
	const intro = stdout.slice(0, stdout.indexOf("Team ["));
	expect(intro).toContain("Mode: existing");
	expect(intro).toContain("Detected: nodejs, react");
	expect(intro).toContain("Always included: reviewer, security");
	expect(intro).toContain("Left out: typescript, nextjs, nestjs");
});

it.concurrent("asks nothing when the owner already wrote the configuration", async () => {
	const { project, run } = setupProject("setup-owner");
	mkdirSync(join(project, ".factory"));
	writeFileSync(join(project, ".factory/config.yml"), "autonomyLevel: 3");
	const result = await run(["setup", "--interactive"], "yes\n");
	expect(result.status).toBe(0);
	expect(result.stdout).toContain("Edit .factory/config.yml to change");
	expect(result.stdout).not.toContain("Autonomy level (");
	const changed = await run(["setup", "--autonomy-level", "2"]);
	expect(changed.status).toBe(2);
	expect(changed.stdout).toContain("Edit it to change your choices");
});

it.concurrent.each([
	["plan", "--approve"],
	["plan", "--interactive"],
	["setup", "--json"],
])("rejects an option %s does not use: %s", async (command, option) => {
	const { run } = setupProject(`option-${command}${option}`);
	expect((await run([command, option, "x"])).status).toBe(1);
});

it.concurrent("refuses a mode that does not fit the project", async () => {
	const { run } = setupProject("setup-mode");
	expect((await run(["plan", "--mode", "existing"])).status).toBe(0);
	const wrong = await run(["setup", "--mode", "new"]);
	expect(wrong.status).toBe(1);
	expect(wrong.stderr).toContain("this project is existing");
});

it.concurrent("diagnoses and removes an installation through the built CLI", async () => {
	const { project, run } = setupProject("lifecycle");
	const missing = await run(["doctor"]);
	expect(missing.status).toBe(1);
	expect(missing.stdout).toContain("failed   installation: Not installed");
	await run([
		"setup",
		"--approve",
		digestOf((await run(["setup"])).stdout) ?? "",
	]);
	const healthy = await run(["doctor", "--json"]);
	expect(healthy.status).toBe(0);
	expect(JSON.parse(healthy.stdout)).toContainEqual(
		expect.objectContaining({ check: "team", status: "ok" }),
	);
	const revision = execFileSync("git", ["rev-parse", "HEAD"], {
		encoding: "utf8",
	}).trim();
	const verify = (commit: string) =>
		run(["verify-runtime", "--revision", commit, "--entry-point", "1"]);
	expect(await verify(revision)).toMatchObject({ status: 0, stderr: "" });
	expect(await verify("b".repeat(40))).toMatchObject({
		status: 1,
		stderr: expect.stringContaining("Run setup to update it"),
	});
	const proposed = await run(["uninstall"]);
	expect(proposed.status).toBe(3);
	expect(proposed.stdout).toContain("If the ruleset is on");
	expect(existsSync(join(project, ".factory/factory.lock"))).toBe(true);
	const digest = digestOf(proposed.stdout) ?? "";
	expect((await run(["uninstall", "--approve", digest])).status).toBe(0);
	expect(readdirSync(project)).toEqual(["package.json"]);
});

/** What the factory puts here once it works on this repository, edits included. */
const installedHere = [
	".factory/config.yml",
	".factory/factory.lock",
	".factory/installation.json",
	".github/workflows/software-factory.yml",
];
/** A copy of this repository as Git knows it, without the factory installed. */
function copyOfThisRepository(name: string) {
	const project = join(workspace, name);
	const list = ["ls-files", "-z", "--cached", "--others", "--exclude-standard"];
	const paths = execFileSync("git", list, { encoding: "utf8" }).split("\0");
	for (const path of paths) {
		if (!path || !existsSync(path) || installedHere.includes(path)) continue;
		mkdirSync(dirname(join(project, path)), { recursive: true });
		cpSync(path, join(project, path), {
			recursive: true,
			verbatimSymlinks: true,
		});
	}
	execFileSync("git", ["init", "-q", project]);
	return {
		project,
		run: (args: string[]) => start(args, { cwd: project }),
	};
}
/** Every file of a folder with a digest of its content, apart from what Git keeps. */
const contentOf = (folder: string) =>
	Object.fromEntries(
		readdirSync(folder, { recursive: true, withFileTypes: true })
			.filter((entry) => entry.isFile())
			.map((entry) => join(entry.parentPath, entry.name))
			.filter((path) => !path.startsWith(join(folder, ".git/")))
			.map((path) => [
				path,
				createHash("sha256").update(readFileSync(path)).digest("hex"),
			]),
	);

it.concurrent("sets the factory up on a copy of its own repository, and leaves no trace when it goes", async () => {
	const { project, run } = copyOfThisRepository("own-repository");
	const before = contentOf(project);
	// The limits that docs/installation.md asks for here.
	const limits = [
		...["--security-profile", "enterprise", "--autonomy-level", "3"],
		...["--max-cost-per-ticket", "5"],
	];
	const proposed = await run(["setup", ...limits]);
	expect(proposed.stdout).not.toContain("conflict");
	expect(proposed.status).toBe(3);
	const digest = digestOf(proposed.stdout) ?? "";
	expect((await run(["setup", ...limits, "--approve", digest])).status).toBe(0);

	const doctor = await run(["doctor", "--json"]);
	expect(doctor.status).toBe(0);
	const found = JSON.parse(doctor.stdout) as { status: string }[];
	expect(new Set(found.map(({ status }) => status))).toEqual(
		new Set(["ok", "skipped"]),
	);
	expect((await run(["validate"])).stdout).toContain("and 18 skills");

	const again = await run(["plan", "--json"]);
	expect(
		JSON.parse(again.stdout).files.map(
			({ action }: { action: string }) => action,
		),
	).toEqual(["unchanged", "unchanged", "unchanged"]);

	const removal = digestOf((await run(["uninstall"])).stdout) ?? "";
	expect((await run(["uninstall", "--approve", removal])).status).toBe(0);
	expect(contentOf(project)).toEqual(before);
});

it.concurrent("simulates a ticket with no permission to write or start anything", async () => {
	const { project, run } = setupProject("simulate");
	await run([
		"setup",
		"--autonomy-level",
		"3",
		"--approve",
		digestOf((await run(["setup", "--autonomy-level", "3"])).stdout) ?? "",
	]);
	const file = join(workspace, "ticket.json");
	const ticket = {
		number: 7,
		title: "Show the empty state",
		body: "Change `src/list.tsx`.\n\n## Acceptance criteria\n- [ ] An empty list says so",
		author: "reporter",
		authorizedBy: "owner",
	};
	writeFileSync(file, JSON.stringify(ticket));
	// Node itself refuses writes, child processes and worker threads here.
	const readOnly = ["--permission", "--allow-fs-read=*"];
	const report = await start(["simulate", file], { cwd: project }, readOnly);
	expect(report.stderr).toBe("");
	expect(JSON.parse(report.stdout)).toMatchObject({
		routing: { lead: "react" },
		outcome: "completed",
	});
	expect((await run(["simulate", file])).stdout).toBe(report.stdout);
	const live = await run(["simulate", file, "--live"]);
	expect(live.status).toBe(1);
	expect(live.stderr).toContain("ticket 7 needs explicit authorization");
	const agreed = await run(["simulate", file, "--live", "--authorize", "7"]);
	expect(agreed.stderr).toContain("no provider for live assessments");
	writeFileSync(join(workspace, "broken.json"), "{");
	const broken = await run(["simulate", join(workspace, "broken.json")]);
	expect(broken.stderr).toContain("as JSON");
});

it.concurrent("previews GitHub settings with the owner's token and changes nothing", async () => {
	const project = join(workspace, "provision");
	mkdirSync(join(project, ".factory"), { recursive: true });
	writeFileSync(
		join(project, ".factory/config.yml"),
		"autonomyLevel: 4\nidentities: {engineering: {appId: 11}, review: {appId: 22}}",
	);
	// Stands in for GitHub: a repository without any settings.
	const preload = join(workspace, "github.mjs");
	writeFileSync(
		preload,
		`globalThis.fetch = async (url, { method, headers }) => {
			if (method !== "GET" || headers.authorization !== "Bearer ghp_owner")
				throw Error("Unexpected request");
			const { pathname } = new URL(url);
			const name = pathname.replace("/repos/acme/shop", "");
			const body = {
				"": { full_name: "acme/shop", default_branch: "trunk" },
				"/labels": [],
				"/rulesets": [],
				"/environments": { environments: [] },
				"/actions/variables": { variables: [] },
				"/actions/permissions": { enabled: true },
				"/actions/workflows": { workflows: [] },
			}[name];
			return new Response(JSON.stringify(body));
		};`,
	);
	const args = ["provision", project];
	expect((await start(args)).stderr).toContain("--repository");
	args.push("--repository", "acme/shop");
	expect((await start(args)).stderr).toContain("GITHUB_TOKEN");
	const preview = await start(args, { token: "ghp_owner" }, [
		"--import",
		`file://${preload}`,
	]);
	expect(preview.stderr).toBe("");
	expect(preview.status).toBe(3);
	expect(preview.stdout).toContain("environment factory-trusted");
	expect(preview.stdout).toContain("files that setup wrote to trunk");
	expect(preview.stdout).toMatch(
		/Target branch: trunk\n.*\n {2}Branch rule: .*It is missing/,
	);
	expect(preview.stdout).toMatch(/provision again with --approve [a-f0-9]{64}/);
	expect(preview.stdout).not.toContain("ghp_owner");
});

/** A project of v0.1.0, and a newer factory to upgrade it with. */
function upgradeProject(name: string) {
	const factory = twoVersions(join(workspace, name, "factory"));
	cpSync(join(workspace, "compiled"), join(factory.root, "dist"), {
		recursive: true,
	});
	const project = earlierProject(
		join(workspace, name, "project"),
		factory.earlier,
	);
	const program = join(factory.root, "dist/apps/cli/src/main.js");
	const run = (args: string[], input = "") =>
		start(["upgrade", ...args], { cwd: project, input }, [], program);
	const workflow = () =>
		readFileSync(
			join(project, ".github/workflows/software-factory.yml"),
			"utf8",
		);
	return { factory, project, run, workflow };
}

it.concurrent("upgrades a v0.1.0 project once its exact plan is approved", async () => {
	const { factory, project, run, workflow } = upgradeProject("upgrade-flags");
	execFileSync("git", [
		...["-C", project, "remote", "add", "origin"],
		"https://github.com/acme/shop.git",
	]);
	const before = contentOf(project);
	const proposed = await run([]);
	expect(proposed.stderr).toBe("");
	expect(proposed.status).toBe(3);
	expect(proposed.stdout).toContain("Nothing was written");
	expect(proposed.stdout).toContain("https://github.com/acme/shop/actions");
	const json = JSON.parse((await run(["--json"])).stdout);
	const digest = digestOf(proposed.stdout) ?? "";
	expect(json.digest).toBe(digest);
	expect((await run(["--approve", "a".repeat(64)])).stderr).toContain(
		"Approval does not match",
	);
	expect(contentOf(project)).toEqual(before);

	const applied = await run(["--approve", digest]);
	expect(applied.status).toBe(0);
	expect(applied.stdout).toContain("Go on with step 1");
	expect(workflow()).toContain(`runtime@${factory.latest}`);
	const again = await run([]);
	expect(again.status).toBe(0);
	expect(again.stdout).toContain("there is nothing to change");
	const fits = await start(
		["verify-runtime", "--revision", factory.latest, "--entry-point", "1"],
		{ cwd: project },
		[],
		join(factory.root, "dist/apps/cli/src/main.js"),
	);
	expect(fits).toMatchObject({ status: 0, stderr: "" });
});

it.concurrent("upgrades for a person who reads every line first, and only after a yes", async () => {
	const { factory, project, run, workflow } = upgradeProject("upgrade-person");
	const before = contentOf(project);
	const refused = await run(["--interactive"], "2\n\nno\n");
	expect(refused.status).toBe(3);
	expect(refused.stdout.split("Type yes or no")).toHaveLength(4);
	expect((await run(["--interactive"], "show\n")).stderr).toContain(
		"Nothing was written",
	);
	expect(contentOf(project)).toEqual(before);
	const agreed = await run(["--interactive"], "show\nyes\n");
	expect(agreed.stdout).toContain(`+  "factory": "${factory.latest}"`);
	expect(agreed.status).toBe(0);
	expect(workflow()).toContain(factory.latest);
});

it.concurrent("upgrades nothing where that would be wrong", async () => {
	const { factory, project, run, workflow } = upgradeProject("upgrade-refused");
	const path = ".github/workflows/software-factory.yml";
	write(project, path, workflow().replace("ubuntu-24.04", "self-hosted"));
	const edited = contentOf(project);
	const conflict = await run([]);
	expect(conflict.status).toBe(2);
	expect(conflict.stdout).toContain(`conflict ${path} (Edited since`);
	expect((await run(["--json"])).status).toBe(2);
	expect(contentOf(project)).toEqual(edited);

	write(project, path, workflow().replace("self-hosted", "ubuntu-24.04"));
	const digest = digestOf((await run([])).stdout) ?? "";
	await run(["--approve", digest]);
	const upgraded = contentOf(project);
	factory.git("checkout", "-q", factory.earlier);
	const program = join(factory.root, "dist/apps/cli/src/main.js");
	const setup = await start(["setup"], { cwd: project }, [], program);
	for (const { status, stderr } of [await run([]), setup]) {
		expect(status).toBe(1);
		expect(stderr).toContain("already uses a newer version");
	}
	expect(contentOf(project)).toEqual(upgraded);

	// A version that only this computer has can't run on GitHub.
	factory.git("checkout", "-q", factory.latest);
	factory.git("commit", "-q", "--allow-empty", "-m", "Mine");
	expect((await run([])).stderr).toContain("is not on GitHub");
	write(factory.root, "compatibility.json", "{}");
	const changed = await run([]);
	expect(changed.status).toBe(1);
	expect(changed.stderr).toContain("Somebody changed files of the factory");
	expect((await run(["--json", "--interactive"])).status).toBe(1);
});

it.concurrent("guides only a person at a terminal", async () => {
	const { project, run } = setupProject("guide");
	const result = await run(["guide", project], "yes\n");
	expect(result.status).toBe(1);
	expect(result.stderr).toContain("it needs a terminal");
	expect(readdirSync(project)).toEqual(["package.json"]);
});

it.concurrent("says what level 4 needs before anybody relies on it", async () => {
	const { project, run } = setupProject("merging");
	mkdirSync(join(project, ".github/workflows"), { recursive: true });
	writeFileSync(
		join(project, ".github/workflows/ship.yml"),
		"name: Ship\non: push\njobs: {go: {steps: [{run: ./deploy.sh}]}}\n",
	);
	const level = ["--autonomy-level", "4"];
	const warning =
		/Deployments: A merge into the default branch can start one.*\.github\/workflows\/ship\.yml/;
	const preview = await run(["setup", ...level]);
	expect(preview.stdout).toMatch(warning);
	expect(preview.stdout).toContain("The factory merges nothing yet");
	expect((await run(["plan", ...level])).stdout).toMatch(warning);
	const planned = JSON.parse((await run(["plan", ...level, "--json"])).stdout);
	expect(planned.merging).toMatchObject({
		isAllowed: false,
		switch: expect.stringContaining("MERGE_ENABLED"),
	});
	expect((await run(["plan", "--autonomy-level", "3"])).stdout).not.toContain(
		"Automatic merging",
	);

	await run(["setup", ...level, "--approve", digestOf(preview.stdout) ?? ""]);
	const file = join(workspace, "merging.json");
	writeFileSync(
		file,
		JSON.stringify({
			number: 7,
			title: "Show the empty state",
			body: "Change `src/list.tsx`.\n\n## Acceptance criteria\n- [ ] It says so",
			author: "reporter",
			authorizedBy: "owner",
		}),
	);
	expect(JSON.parse((await run(["simulate", file])).stdout)).toMatchObject({
		humanActions: expect.arrayContaining(["Merge the pull request"]),
		merging: {
			isAllowed: false,
			deployments: [".github/workflows/ship.yml"],
			branchRule: expect.stringContaining("Software Factory"),
		},
	});
});
