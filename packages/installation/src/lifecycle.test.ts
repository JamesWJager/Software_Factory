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
import { parseProjectConfig } from "../../config/src/index.js";
import {
	applyInstallation,
	diagnose,
	planInstallation,
	planRemoval,
	removeInstallation,
	renderRemoval,
} from "./index.js";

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

it("removes a workflow in which only the time limits or comments changed", () => {
	const root = project();
	install(root, complete, "b");
	const ours = `# Ours\n${read(root, workflowPath).replace("timeout-minutes: 90", "timeout-minutes: 30")}`;
	expect(ours).toContain("timeout-minutes: 30");
	write(root, workflowPath, ours);
	// Whatever the configuration says by now.
	write(root, configPath, "autonomyLevel: 1 # ours");
	const plan = planRemoval(process.cwd(), root);
	expect(actions(plan.files)).toMatchObject({
		[configPath]: "keep",
		[workflowPath]: "delete",
	});
	uninstall(root);
	expect(existsSync(join(root, workflowPath))).toBe(false);
});

it("keeps a workflow with other edits, and warns that it still runs", () => {
	const root = project();
	install(root, complete);
	const before = read(root, workflowPath);
	for (const edited of [
		before.replace("fail-fast: false", "fail-fast: true"),
		`${before}  ours:\n    runs-on: ubuntu-latest\n    steps: []\n`,
		"on: push",
		"{",
	]) {
		write(root, workflowPath, edited);
		const plan = planRemoval(process.cwd(), root);
		expect(actions(plan.files)[workflowPath]).toBe("keep");
		expect(renderRemoval(plan)).toMatch(
			/keep +\.github\/workflows\/software-factory\.yml: You edited it, so it stays and goes on starting the factory\. Delete it yourself/,
		);
	}
	uninstall(root);
	expect(read(root, workflowPath)).toBe("{");
});

it("says what stays on GitHub, and that its rule would block every merge", () => {
	const root = project();
	install(root);
	const text = renderRemoval(planRemoval(process.cwd(), root));
	expect(text).toContain("the ruleset Software Factory");
	expect(text).toContain("no pull request can be merged");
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
