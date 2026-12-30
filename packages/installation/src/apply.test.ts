import {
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
import { applyInstallation, planInstallation } from "./index.js";

const roots: string[] = [];
function project(files: Record<string, string> = {}) {
	const root = mkdtempSync(join(tmpdir(), "factory-apply-"));
	roots.push(root);
	for (const [path, text] of Object.entries(files)) {
		mkdirSync(dirname(join(root, path)), { recursive: true });
		writeFileSync(join(root, path), text);
	}
	return root;
}
afterEach(() => {
	for (const root of roots.splice(0))
		rmSync(root, { recursive: true, force: true });
});
const input = (projectRoot: string, yaml = "autonomyLevel: 2") => ({
	factoryRoot: process.cwd(),
	factoryRevision: "a".repeat(40),
	projectRoot,
	choices: parseProjectConfig(yaml),
});
const read = (root: string, path: string) =>
	readFileSync(join(root, path), "utf8");

it("writes exactly the plan that was approved", () => {
	const root = project();
	const plan = planInstallation(input(root));
	expect(plan.mode).toBe("new");
	applyInstallation(input(root), plan.digest);
	for (const file of plan.files) {
		if (file.action !== "create") throw Error("Expected a new file");
		expect(read(root, file.path)).toBe(file.content);
	}
	const again = planInstallation(input(root));
	expect(again.mode).toBe("installed");
	expect(again.files.every((file) => file.action === "unchanged")).toBe(true);
});

it("writes nothing without an approval of the current plan", () => {
	const root = project({ "main.go": "package main" });
	const { digest } = planInstallation(input(root));
	writeFileSync(join(root, "go.mod"), "module x");
	for (const approval of ["", "yes", digest])
		expect(() => applyInstallation(input(root), approval)).toThrow(
			"Approval does not match the current plan",
		);
	expect(() =>
		applyInstallation(
			input(root, "autonomyLevel: 3"),
			planInstallation(input(root)).digest,
		),
	).toThrow("Approval does not match the current plan");
	expect(readdirSync(root).sort()).toEqual(["go.mod", "main.go"]);
});

it("writes nothing while a conflict is open, even when approved", () => {
	const root = project({ ".factory/factory.lock": "theirs" });
	const { digest } = planInstallation(input(root));
	expect(() => applyInstallation(input(root), digest)).toThrow(
		"Resolve conflicts first: .factory/factory.lock",
	);
	expect(readdirSync(join(root, ".factory"))).toEqual(["factory.lock"]);
	expect(read(root, ".factory/factory.lock")).toBe("theirs");
});

it("adopts an unrecorded factory and keeps the owner's configuration", () => {
	const source = project({ "main.go": "" });
	applyInstallation(input(source), planInstallation(input(source)).digest);
	const config = "# Ours\nautonomyLevel: 2\n";
	const older = read(source, ".factory/factory.lock").replace(
		"a".repeat(40),
		"b".repeat(40),
	);
	const root = project({
		"main.go": "",
		".factory/config.yml": config,
		".factory/factory.lock": older,
	});
	const plan = planInstallation(input(root));
	expect(plan.mode).toBe("adoption");
	expect(plan.files.map((f) => f.action)).toEqual([
		"unchanged",
		"update",
		"create",
	]);
	applyInstallation(input(root), plan.digest);
	expect(read(root, ".factory/config.yml")).toBe(config);
	expect(read(root, ".factory/factory.lock")).toContain("a".repeat(40));
	expect(planInstallation(input(root)).mode).toBe("installed");
});

it("remembers earlier files, and an owner's edits, across later changes", () => {
	const root = project();
	applyInstallation(input(root), planInstallation(input(root)).digest);
	writeFileSync(join(root, ".factory/config.yml"), "autonomyLevel: 1 # ours");
	const next = { ...input(root, "{}"), factoryRevision: "c".repeat(40) };
	applyInstallation(next, planInstallation(next).digest);
	const manifest = JSON.parse(read(root, ".factory/installation.json"));
	expect(Object.keys(manifest.files)).toEqual([
		".factory/config.yml",
		".factory/factory.lock",
		".github/workflows/software-factory.yml",
		"AGENTS.md",
	]);
	expect(
		planInstallation({ ...next, ...{ choices: input(root).choices } })
			.conflicts,
	).toEqual([".factory/config.yml"]);
});

it("proposes conventions for a new project only", () => {
	const paths = (files: Record<string, string>) =>
		planInstallation(input(project(files))).files.map((f) => f.path);
	expect(paths({ "README.md": "# Idea" })).toContain("AGENTS.md");
	expect(paths({ "main.go": "" })).not.toContain("AGENTS.md");
	expect(paths({ "CLAUDE.md": "Ours" })).not.toContain("AGENTS.md");
});

it("does not write through a symbolic link", () => {
	const outside = project();
	const root = project();
	symlinkSync(outside, join(root, ".factory"));
	expect(() => applyInstallation(input(root), "any")).toThrow(
		".factory is not a regular directory",
	);
	expect(readdirSync(outside)).toEqual([]);
});
