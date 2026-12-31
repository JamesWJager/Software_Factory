import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { parse } from "yaml";
import { parseProjectConfig } from "../../config/src/index.js";
import {
	applyInstallation,
	diagnose,
	planInstallation,
	planRemoval,
	removeInstallation,
	renderRemoval,
} from "./index.js";
import { recordOf } from "./manifest.js";

const configPath = ".factory/config.yml";
const workflowPath = ".github/workflows/software-factory.yml";
const lockPath = ".factory/factory.lock";
const manifestPath = ".factory/installation.json";
const roots: string[] = [];
function project(files: Record<string, string> = {}) {
	const root = mkdtempSync(join(tmpdir(), "factory-lifecycle-"));
	roots.push(root);
	for (const [path, text] of Object.entries(files)) write(root, path, text);
	return root;
}
afterEach(() => {
	for (const root of roots.splice(0))
		rmSync(root, { recursive: true, force: true });
});
function write(root: string, path: string, text: string) {
	mkdirSync(dirname(join(root, path)), { recursive: true });
	writeFileSync(join(root, path), text);
}
const read = (root: string, path: string) =>
	readFileSync(join(root, path), "utf8");
const input = (
	projectRoot: string,
	yaml = "autonomyLevel: 2",
	revision = "a",
) => ({
	factoryRoot: process.cwd(),
	factoryRevision: revision.repeat(40),
	projectRoot,
	choices: parseProjectConfig(yaml),
});
function install(root: string, yaml?: string, revision?: string) {
	const setup = input(root, yaml, revision);
	return applyInstallation(setup, planInstallation(setup).digest);
}
const uninstall = (root: string) =>
	removeInstallation(
		process.cwd(),
		root,
		planRemoval(process.cwd(), root).digest,
	);
const actions = (files: { path: string; action: string }[]) =>
	Object.fromEntries(files.map((file) => [file.path, file.action]));
/** Makes the write of one file fail, as a crash or full disk would. */
function interrupt(root: string, path: string, yaml?: string) {
	const obstacle = join(root, `${path}.factory-tmp`);
	mkdirSync(join(obstacle, "in-the-way"), { recursive: true });
	expect(() => install(root, yaml)).toThrow();
	rmSync(obstacle, { recursive: true });
}

/** The state a crash leaves when it strikes before the last file is written. */
function installWithoutConventions(root: string) {
	install(root);
	rmSync(join(root, "AGENTS.md"));
	const record = JSON.parse(read(root, manifestPath));
	const { digest, previous } = record.files["AGENTS.md"];
	record.files["AGENTS.md"] = { digest: null, previous, pending: digest };
	write(root, manifestPath, JSON.stringify(record));
}

it("resumes an interrupted setup and completes only what is missing", () => {
	const root = project();
	installWithoutConventions(root);
	expect(actions(planInstallation(input(root)).files)).toEqual({
		[configPath]: "unchanged",
		[lockPath]: "unchanged",
		[workflowPath]: "unchanged",
		"AGENTS.md": "create",
	});
	install(root);
	expect(read(root, "AGENTS.md")).toContain("Engineering conventions");
	const whole = project();
	install(whole);
	expect(read(root, manifestPath)).toBe(read(whole, manifestPath));
});

it("lets a resumed setup use different choices", () => {
	const root = project({ "main.go": "" });
	interrupt(root, lockPath);
	install(root, "autonomyLevel: 3");
	expect(read(root, configPath)).toContain("autonomyLevel: 3");
});

it("does not overwrite an edit made while setup was interrupted", () => {
	const root = project({ "main.go": "" });
	interrupt(root, lockPath);
	write(root, configPath, "autonomyLevel: 1");
	expect(planInstallation(input(root)).conflicts).toEqual([configPath]);
});

it("still recognizes its own file after resuming with the choices on disk", () => {
	const root = project({ "main.go": "" });
	install(root);
	interrupt(root, configPath, "autonomyLevel: 3");
	install(root);
	expect(
		planRemoval(process.cwd(), root).files.every((f) => f.action === "delete"),
	).toBe(true);
	expect(planInstallation(input(root, "autonomyLevel: 3")).conflicts).toEqual(
		[],
	);
});

it("still recognizes its own file after two interruptions", () => {
	const root = project({ "main.go": "" });
	interrupt(root, lockPath, "autonomyLevel: 1");
	interrupt(root, configPath, "autonomyLevel: 3");
	expect(planInstallation(input(root)).conflicts).toEqual([]);
	expect(actions(planRemoval(process.cwd(), root).files)).toEqual({
		[configPath]: "delete",
		[lockPath]: "gone",
		[workflowPath]: "gone",
	});
});

it("cleans up after a write that was killed", () => {
	const root = project();
	write(root, `${manifestPath}.factory-tmp`, "half");
	expect(planInstallation(input(root)).mode).toBe("new");
	install(root);
	write(root, `${lockPath}.factory-tmp`, "half");
	uninstall(root);
	expect(readdirSync(root)).toEqual([]);
});

it("keeps a file the owner replaced with a link, and removes the rest", () => {
	const root = project();
	install(root);
	rmSync(join(root, "AGENTS.md"));
	write(root, "CLAUDE.md", "ours");
	symlinkSync("CLAUDE.md", join(root, "AGENTS.md"));
	expect(actions(planRemoval(process.cwd(), root).files)["AGENTS.md"]).toBe(
		"keep",
	);
	uninstall(root);
	expect(readdirSync(root).sort()).toEqual(["AGENTS.md", "CLAUDE.md"]);
	expect(read(root, "CLAUDE.md")).toBe("ours");
});

it("removes what it installed and nothing else", () => {
	const root = project({
		"main.go": "package main",
		".factory/policies/ours.yml": "",
	});
	install(root, "{}");
	write(root, ".factory/notes.md", "ours");
	uninstall(root);
	expect(readdirSync(join(root, ".factory")).sort()).toEqual([
		"notes.md",
		"policies",
	]);
	expect(read(root, "main.go")).toBe("package main");
	const empty = project();
	install(empty);
	uninstall(empty);
	expect(readdirSync(empty)).toEqual([]);
});

it("keeps the owner's other workflows when it removes its own", () => {
	const root = project({ ".github/workflows/ci.yml": "ours" });
	install(root);
	uninstall(root);
	expect(readdirSync(join(root, ".github/workflows"))).toEqual(["ci.yml"]);
});

it("keeps the owner's edits on removal and says so", () => {
	const root = project();
	install(root);
	write(root, configPath, "autonomyLevel: 1 # ours");
	const plan = planRemoval(process.cwd(), root);
	expect(actions(plan.files)).toEqual({
		[configPath]: "keep",
		[lockPath]: "delete",
		[workflowPath]: "delete",
		"AGENTS.md": "delete",
	});
	uninstall(root);
	expect(read(root, configPath)).toBe("autonomyLevel: 1 # ours");
	expect(readdirSync(join(root, ".factory"))).toEqual(["config.yml"]);
});

const complete =
	"{autonomyLevel: 3, credentials: {providerSecret: CLAUDE_KEY}, identities: {engineering: {appId: 11}, review: {appId: 22}}, checks: {workflows: [CI]}}";

const shorter = (text: string) =>
	`# Ours: was runtime@${"d".repeat(40)}\n${text.replace(/timeout-minutes: \d+/, "timeout-minutes: 7")}`;
/** What a manifest looks like that an earlier factory wrote. */
function forgetLimits(root: string) {
	const record = JSON.parse(read(root, manifestPath));
	delete record.files[workflowPath].unadjusted;
	write(root, manifestPath, JSON.stringify(record));
}

it.each([
	["everything", complete],
	["no secrets yet", "autonomyLevel: 3"],
	["no review App", complete.replace(", review: {appId: 22}", "")],
	[
		"no checks to wait for",
		complete.replace(", checks: {workflows: [CI]}", ""),
	],
])("removes a workflow in which only limits or comments changed: %s", (_, yaml) => {
	for (const isOld of [false, true]) {
		const root = project();
		install(root, yaml, "b");
		if (isOld) forgetLimits(root);
		write(root, workflowPath, shorter(read(root, workflowPath)));
		// A record of the workflow counts, whatever the configuration says by now.
		write(
			root,
			configPath,
			isOld ? `${read(root, configPath)}# ours` : "autonomyLevel: 1 # ours",
		);
		expect(actions(planRemoval(process.cwd(), root).files)).toMatchObject({
			[configPath]: "keep",
			[workflowPath]: "delete",
		});
		uninstall(root);
		expect(existsSync(join(root, workflowPath))).toBe(false);
	}
});

it("recognizes the workflow of a factory that wrote others", () => {
	const root = project();
	install(root, complete);
	const older = read(root, workflowPath).replaceAll(
		"ubuntu-24.04",
		"ubuntu-22.04",
	);
	const record = JSON.parse(read(root, manifestPath));
	record.files[workflowPath] = {
		previous: null,
		...recordOf(workflowPath, older),
	};
	write(root, manifestPath, JSON.stringify(record));
	write(root, workflowPath, shorter(older));
	expect(actions(planRemoval(process.cwd(), root).files)[workflowPath]).toBe(
		"delete",
	);
	// An update keeps the limits, and what it writes is recognized as well.
	const updated = project();
	install(updated, complete, "b");
	write(updated, workflowPath, shorter(read(updated, workflowPath)));
	install(updated, complete, "c");
	expect(read(updated, workflowPath)).toContain("timeout-minutes: 7");
	write(
		updated,
		workflowPath,
		read(updated, workflowPath).replace(/: 7$/m, ": 8"),
	);
	expect(actions(planRemoval(process.cwd(), updated).files)[workflowPath]).toBe(
		"delete",
	);
});

it("keeps a workflow with other edits, and warns if it still runs", () => {
	const root = project();
	install(root, complete);
	const before = read(root, workflowPath);
	const record = read(root, manifestPath);
	const says = (edited: string) => {
		write(root, workflowPath, edited);
		const plan = planRemoval(process.cwd(), root);
		expect(actions(plan.files)[workflowPath]).toBe("keep");
		return renderRemoval(plan);
	};
	for (const edited of [
		before.replace("fail-fast: false", "fail-fast: true"),
		`${before}  ours:\n    runs-on: ubuntu-latest\n    steps: []\n`,
		`${before}  ours:\n    uses: ./.github/workflows/x.yml\n`,
		`${before}  ours:\n    steps:\n      - with:\n      - run: 1\n        with: {a: 1}\n`,
		before.replace("      - CI", "      - CI\n      - Ours"),
		before.replace("timeout-minutes: 90", "timeout-minutes: 900"),
		before.replaceAll("CLAUDE_KEY", "OTHER_KEY"),
		before.replaceAll(/runtime@\w+/g, "runtime@main"),
		`${before}x: &a\n  b: *a\n`,
	])
		for (const isOld of [false, true]) {
			write(root, manifestPath, record);
			if (isOld) forgetLimits(root);
			expect(edited).not.toBe(before);
			expect(says(edited)).toContain(
				"software-factory.yml: You edited it, so it stays and can go on starting the factory. Delete it yourself",
			);
		}
	const odd = `on: push\njobs: {a: {steps: [{with: {engineering-key: {toString: x}}}]}}`;
	for (const edited of ["on: push", "{", "", odd])
		expect(says(edited)).toContain(
			"software-factory.yml: You edited it, so it stays\n",
		);
	uninstall(root);
	expect(read(root, workflowPath)).toBe(odd);
});

it("accepts every way to write the same workflow", () => {
	const root = project();
	install(root, complete, "b");
	const before = read(root, workflowPath);
	const record = read(root, manifestPath);
	const same = parse(before);
	const reversed = (value: unknown): unknown =>
		Array.isArray(value)
			? value.map(reversed)
			: value && typeof value === "object"
				? Object.fromEntries(
						Object.entries(value)
							.reverse()
							.map(([key, part]) => [key, reversed(part)]),
					)
				: value;
	for (const text of [
		before.replaceAll(/uses: (.*)/g, '"uses" : "$1"'),
		before.replaceAll(/uses: (.*)/g, "uses: >-\n          $1"),
		JSON.stringify(same),
		JSON.stringify(reversed(same)),
	]) {
		write(root, workflowPath, text);
		const plan = planInstallation(input(root, complete, "c"));
		expect(actions(plan.files)[workflowPath]).toBe("update");
		for (const isOld of [false, true]) {
			write(root, manifestPath, record);
			if (isOld) forgetLimits(root);
			expect(
				actions(planRemoval(process.cwd(), root).files)[workflowPath],
			).toBe("delete");
		}
	}
});

it("removes the workflow first, so that an interruption leaves nothing running", () => {
	const root = project();
	install(root, complete);
	const [first] = planRemoval(process.cwd(), root).files;
	expect(first).toEqual({ path: workflowPath, action: "delete" });
});

it("recognizes its files after Git changed the line endings, as on Windows", () => {
	const local = {
		".factory/agents/ours/AGENT.md": readFileSync(
			"agents/react/AGENT.md",
			"utf8",
		).replace("id: react", "id: ours"),
	};
	const root = project(local);
	install(root, complete);
	const lock = read(root, lockPath);
	const paths = [configPath, lockPath, workflowPath, manifestPath];
	for (const path of [...paths, ...Object.keys(local)])
		write(root, path, read(root, path).replace(/\r?\n/g, "\r\n"));

	expect(
		new Set(
			Object.values(actions(planInstallation(input(root, complete)).files)),
		),
	).toEqual(new Set(["unchanged"]));
	for (const { check: name, status } of diagnose(input(root)))
		if (!["git", "github", "provider"].includes(name))
			expect([name, status]).toEqual([name, "ok"]);

	// The next version still finds no edit, and writes the usual line endings.
	install(root, complete, "b");
	expect(read(root, lockPath)).toBe(lock.replace(/a{40}/, "b".repeat(40)));

	write(root, lockPath, read(root, lockPath).replace(/\r?\n/g, "\r\n"));
	uninstall(root);
	for (const path of paths) expect(existsSync(join(root, path))).toBe(false);
});

it("does not bring a workflow of the factory back", () => {
	const root = project({ "main.go": "" });
	install(root, complete, "b");
	rmSync(join(root, manifestPath));
	install(root, complete);
	install(root, complete, "c");
	expect(actions(planRemoval(process.cwd(), root).files)[workflowPath]).toBe(
		"delete",
	);
	uninstall(root);
	expect(existsSync(join(root, workflowPath))).toBe(false);
});

it("says what stays on GitHub, and what the ruleset would block", () => {
	const root = project();
	install(root);
	const text = renderRemoval(planRemoval(process.cwd(), root));
	expect(text).toContain("the ruleset Software Factory");
	expect(text).toContain("If the ruleset is on");
	expect(text).toContain(
		"no pull request into the default branch can be merged",
	);
});

it("restores the lockfile it replaced when it adopted a project", () => {
	const source = project({ "main.go": "" });
	install(source, undefined, "b");
	const original = read(source, lockPath);
	const root = project({ "main.go": "", [lockPath]: original });
	install(root);
	install(root, undefined, "c");
	expect(read(root, lockPath)).toContain("c".repeat(40));
	expect(actions(planRemoval(process.cwd(), root).files)[lockPath]).toBe(
		"restore",
	);
	uninstall(root);
	expect(read(root, lockPath)).toBe(original);
	expect(existsSync(join(root, configPath))).toBe(false);
});

it("finishes a removal that was interrupted", () => {
	const root = project();
	install(root);
	rmSync(join(root, lockPath));
	expect(actions(planRemoval(process.cwd(), root).files)[lockPath]).toBe(
		"gone",
	);
	uninstall(root);
	expect(readdirSync(root)).toEqual([]);
});

it("removes nothing without approval of the current removal plan", () => {
	const root = project();
	install(root);
	const { digest } = planRemoval(process.cwd(), root);
	write(root, "AGENTS.md", "edited");
	expect(() => removeInstallation(process.cwd(), root, digest)).toThrow(
		"Approval does not match the current plan",
	);
	expect(existsSync(join(root, lockPath))).toBe(true);
	expect(() => planRemoval(process.cwd(), project())).toThrow(
		"No installation manifest",
	);
});

it("refuses a record that claims files the factory never installs", () => {
	const root = project({ "main.go": "" });
	install(root);
	const record = JSON.parse(read(root, manifestPath));
	for (const path of ["main.go", "../outside", "/etc/passwd"]) {
		const files = { [path]: record.files[lockPath] };
		write(root, manifestPath, JSON.stringify({ ...record, files }));
		expect(() => planRemoval(process.cwd(), root)).toThrow(
			"Invalid installation manifest",
		);
	}
});

const check = (root: string) =>
	Object.fromEntries(
		diagnose({
			factoryRoot: process.cwd(),
			factoryRevision: "a".repeat(40),
			projectRoot: root,
		}).map((result) => [result.check, result]),
	);

it("reports a healthy installation and what it could not check", () => {
	const root = project({ ".git/HEAD": "" });
	install(root);
	const results = check(root);
	for (const name of [
		"configuration",
		"team",
		"installation",
		"lockfile",
		"git",
	])
		expect(results[name]?.status, name).toBe("ok");
	for (const name of ["github", "provider"])
		expect(results[name]?.status, name).toBe("skipped");
});

it("reports each failure with what to do, without stopping at the first", () => {
	const root = project({ "main.go": "" });
	install(root);
	write(root, configPath, "credentials: {providerSecret: sk-ant-synthetic}");
	write(root, lockPath, "{}");
	const results = check(root);
	expect(results.configuration).toMatchObject({ status: "failed" });
	expect(results.team).toMatchObject({ status: "skipped" });
	expect(results.lockfile).toMatchObject({ status: "failed" });
	expect(results.git).toMatchObject({ status: "warning" });
	expect(JSON.stringify(results)).not.toContain("sk-ant");
});

it("reports a missing, damaged or interrupted installation", () => {
	expect(check(project()).installation).toMatchObject({
		status: "failed",
		detail: "Not installed. Run setup.",
	});
	const damaged = project({ [manifestPath]: "{" });
	expect(check(damaged).installation).toMatchObject({
		status: "failed",
		detail: "Invalid installation manifest",
	});
	const root = project({ "main.go": "" });
	interrupt(root, lockPath);
	expect(existsSync(join(root, configPath))).toBe(true);
	expect(check(root).installation?.detail).toContain("interrupted");
});

it("reports a team override that no longer resolves", () => {
	const root = project({ "main.go": "" });
	install(root);
	write(root, ".factory/agents/security/AGENT.md", "replacement");
	expect(check(root).team).toMatchObject({
		status: "failed",
		detail: "Cannot replace built-in agent: security",
	});
});

it("reports a lockfile left behind by a newer factory", () => {
	const root = project({ "main.go": "" });
	install(root, undefined, "b");
	expect(check(root).lockfile).toMatchObject({ status: "warning" });
	expect(check(root).lockfile?.detail).toContain("Run setup to update");
});

it.each([
	["damaged", "{}"],
	["missing", undefined],
])("gives advice that repairs a %s lockfile", (_case, content) => {
	const root = project({ "main.go": "" });
	install(root);
	if (content) write(root, lockPath, content);
	else rmSync(join(root, lockPath));
	expect(check(root).lockfile).toMatchObject({
		status: "failed",
		detail: `${lockPath} was edited or deleted. Delete it if it is still there, then run setup again.`,
	});
	rmSync(join(root, lockPath), { force: true });
	install(root);
	expect(check(root).lockfile).toMatchObject({ status: "ok" });
});

it("explains what to do about a manifest from before this format", () => {
	const root = project({ [manifestPath]: '{"version":1,"files":[]}' });
	expect(() => planInstallation(input(root))).toThrow(
		"Delete .factory/installation.json and run setup again",
	);
});
