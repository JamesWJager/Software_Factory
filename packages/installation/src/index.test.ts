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
import {
	loadProjectConfig,
	parseProjectConfig,
} from "../../config/src/index.js";
import { ticketStates } from "../../lifecycle/src/index.js";
import {
	clearingColor,
	clearingDescription,
	digest,
	labelColors,
	planInstallation,
	renderPlan,
} from "./index.js";

const roots: string[] = [];
function project(files: Record<string, string> = {}) {
	const root = mkdtempSync(join(tmpdir(), "factory-install-"));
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
const contents = (root: string) =>
	readdirSync(root, { recursive: true, encoding: "utf8", withFileTypes: true })
		.filter((entry) => entry.isFile())
		.map((entry) => {
			const path = join(entry.parentPath, entry.name);
			return [path, readFileSync(path, "utf8")];
		})
		.sort();
const plan = (projectRoot: string, yaml?: string, resources?: object) =>
	planInstallation({
		factoryRoot: process.cwd(),
		factoryRevision: "a".repeat(40),
		projectRoot,
		// Without other choices, setup starts from the existing configuration.
		choices:
			yaml === undefined
				? existsSync(join(projectRoot, configPath))
					? loadProjectConfig(join(projectRoot, configPath))
					: parseProjectConfig("{}")
				: parseProjectConfig(yaml),
		...(resources ? { resources: resources as never } : {}),
	});
const file = (result: ReturnType<typeof plan>, path: string) =>
	result.files.find((f) => f.path === path);
function proposed(change: ReturnType<typeof file>) {
	if (!change || change.action === "unchanged") throw Error("No content");
	return change.content;
}
const configPath = ".factory/config.yml";
const lockPath = ".factory/factory.lock";
/** What applying the plan would leave behind, with the factory's record of it. */
function installed(yaml: string) {
	const files = plan(project(), yaml).files;
	return {
		...Object.fromEntries(files.map((f) => [f.path, proposed(f)])),
		".factory/installation.json": JSON.stringify({
			version: 2,
			files: Object.fromEntries(
				files.map((f) => [
					f.path,
					{ digest: digest(proposed(f)), previous: null },
				]),
			),
		}),
	};
}

it("proposes the files a new project needs and writes nothing", () => {
	const root = project({ "package.json": '{"dependencies":{"react":"19"}}' });
	const before = contents(root);
	const result = plan(root, "autonomyLevel: 2");
	expect(contents(root)).toEqual(before);
	expect(result.files.map((f) => [f.path, f.action, f.owner])).toEqual([
		[configPath, "create", "project"],
		[lockPath, "create", "factory"],
		[".github/workflows/software-factory.yml", "create", "factory"],
	]);
	expect(parseProjectConfig(proposed(file(result, configPath)))).toEqual(
		parseProjectConfig("autonomyLevel: 2"),
	);
	expect(result.conflicts).toEqual([]);
	expect(result.project.technologies.map((t) => t.name)).toContain("react");
});

it("pins the exact team, agent and skill revisions it selected", () => {
	const lock = JSON.parse(proposed(file(plan(project(), "{}"), lockPath)));
	expect(lock).toMatchObject({
		version: 1,
		factory: "a".repeat(40),
		team: { id: "fullstack-typescript" },
		skills: {
			source: "mattpocock/skills",
			revision: "558baad362af1352fb24c7998d758ba15ed8d581",
		},
	});
	expect(lock.agents.react).toEqual({
		version: "0.1.0",
		digest: expect.stringMatching(/^[a-f0-9]{64}$/),
	});
});

it("produces the same plan and digest for the same project and choices", () => {
	const files = { "package.json": "{}", "go.mod": "module x" };
	const first = plan(project(files), "autonomyLevel: 2");
	expect(plan(project(files), "autonomyLevel: 2")).toEqual(first);
	expect(plan(project(files), "autonomyLevel: 3").digest).not.toBe(
		first.digest,
	);
});

it("finds nothing to change after its own installation", () => {
	const root = project(installed("autonomyLevel: 2"));
	expect(plan(root).files.map((f) => f.action)).toEqual([
		"unchanged",
		"unchanged",
		"unchanged",
	]);
});

it("updates files the factory wrote and nobody edited", () => {
	const result = plan(project(installed("{}")), "autonomyLevel: 3");
	expect(file(result, configPath)).toMatchObject({ action: "update" });
	expect(renderPlan(result)).toContain("-autonomyLevel: 1");
	expect(renderPlan(result)).toContain("+autonomyLevel: 3");
});

it("keeps an owner's edited configuration unless other choices are given", () => {
	const files = installed("{}");
	const edited = "# Ours: sk-ant-synthetic\nautonomyLevel: 2\n";
	const root = project({ ...files, [configPath]: edited });
	const kept = plan(root);
	expect(file(kept, configPath)).toEqual({
		path: configPath,
		owner: "project",
		action: "unchanged",
	});
	expect(JSON.stringify(kept)).not.toContain("sk-ant");
	const other = plan(root, "autonomyLevel: 3");
	expect(file(other, configPath)).toMatchObject({
		action: "conflict",
		reason: "You wrote or edited this file. Edit it to change your choices",
	});
	expect(other.conflicts).toEqual([configPath]);
});

it.each([
	[
		"an unrelated lockfile",
		{ [lockPath]: "someone else's" },
		"Exists and was not created by the factory",
	],
	[
		"a lockfile the owner edited",
		{ ...installed("{}"), [lockPath]: "{}" },
		"Edited since the factory wrote it",
	],
])("reports %s as a conflict without repeating its content", (_, files, reason) => {
	const result = plan(project(files), "{}");
	expect(file(result, lockPath)).toMatchObject({ action: "conflict", reason });
	expect(JSON.stringify(result)).not.toContain("someone else's");
});

it("does not claim a file that neither a record nor its format ties to the factory", () => {
	const files = installed("{}");
	const owner = (result: ReturnType<typeof plan>) =>
		file(result, lockPath)?.owner;
	expect(owner(plan(project(files)))).toBe("factory");
	expect(owner(plan(project({ [lockPath]: "theirs" })))).toBe("project");
});

it("changes the plan digest when a conflicting file changes", () => {
	const conflicting = (content: string) =>
		plan(project({ [lockPath]: content }), "{}").digest;
	expect(conflicting("a")).toBe(conflicting("a"));
	expect(conflicting("a")).not.toBe(conflicting("b"));
});

it("pins a disabled specialist whose guidance others still inherit", () => {
	const locked = (yaml: string) =>
		JSON.parse(proposed(file(plan(project(), yaml), lockPath))).agents;
	expect(locked("disabledAgents: [react]")).toHaveProperty("react");
	expect(locked("disabledAgents: [react, nextjs]")).not.toHaveProperty("react");
});

it("offers to put back a file it needs that was deleted", () => {
	const { [lockPath]: _, ...files } = installed("{}");
	expect(file(plan(project(files), "{}"), lockPath)).toMatchObject({
		action: "create",
		owner: "factory",
	});
});

it("does not follow symbolic links out of the project", () => {
	const outside = project({ "config.yml": "autonomyLevel: 3" });
	const root = project();
	symlinkSync(outside, join(root, ".factory"));
	expect(() => plan(root, "{}")).toThrow(".factory is not a regular directory");
});

it("does not echo an existing configuration it cannot validate", () => {
	const root = project({
		[configPath]: "credentials: {providerSecret: sk-ant-synthetic}",
	});
	expect(() => plan(root)).toThrow(/^Invalid project configuration/);
	const result = plan(root, "{}");
	expect(file(result, configPath)?.action).toBe("conflict");
	expect(JSON.stringify(result)).not.toContain("sk-ant");
});

it("refuses choices that cannot resolve to a team", () => {
	expect(() => plan(project(), "disabledAgents: [reviewer]")).toThrow(
		"Cannot disable required agent",
	);
});

it("lists GitHub resources as unverified until their current state is known", () => {
	const { resources } = plan(
		project(),
		"{credentials: {providerSecret: CLAUDE_KEY}, identities: {engineering: {appId: 11}, review: {appId: 22}}}",
	);
	expect(resources).toContainEqual(
		expect.objectContaining({
			kind: "label",
			name: "needs-triage",
			action: "unverified",
		}),
	);
	expect(resources.filter((r) => r.kind === "secret")).toEqual([
		expect.objectContaining({
			name: "FACTORY_ENGINEERING_KEY",
			action: "manual",
		}),
		expect.objectContaining({ name: "FACTORY_REVIEW_KEY", action: "manual" }),
		expect.objectContaining({ name: "CLAUDE_KEY", action: "manual" }),
	]);
});

it("creates only missing labels and leaves existing ones to their owner", () => {
	const { resources } = plan(project(), "{}", {
		repository: "acme/shop",
		defaultBranch: "main",
		labels: [{ name: "Blocked", color: "d73a4a", description: null }],
		environments: [],
		ruleset: "missing",
		actionsEnabled: true,
		workflows: [],
	});
	const action = (name: string) =>
		resources.find((r) => r.kind === "label" && r.name === name);
	expect(action("blocked")).toMatchObject({
		action: "unchanged",
		owner: "project",
	});
	expect(action("in-review")).toMatchObject({
		action: "create",
		owner: "factory",
	});
});

it("rejects an installation record it cannot trust", () => {
	for (const record of ["{", '{"version":3,"files":{}}'])
		expect(() =>
			plan(project({ ".factory/installation.json": record }), "{}"),
		).toThrow("Invalid installation manifest");
});

it("gives every ticket state a color of its own", () => {
	const colors = Object.values(labelColors);
	expect(new Set(colors).size).toBe(Object.keys(ticketStates).length);
	for (const color of colors) expect(color).toMatch(/^[a-f0-9]{6}$/);
	// These stand for a label without a color, so it would change every time.
	expect(colors).not.toContain("c5def5");
	expect(colors).not.toContain("ededed");
});

it("tracks every ticket state as a label", () => {
	expect(
		plan(project())
			.resources.filter((r) => r.kind === "label")
			.map((r) => r.name),
	).toEqual(Object.keys(ticketStates));
});

it("adds the label for clearances once the project has a review App", () => {
	const label = (choices: string) =>
		plan(project(), choices).resources.find(
			({ name }) => name === "skip-factory-review",
		);
	expect(label("{}")).toBeUndefined();
	expect(
		label("identities: { engineering: { appId: 1 }, review: { appId: 2 } }"),
	).toMatchObject({ kind: "label", owner: "factory" });
	expect(Object.values(labelColors)).not.toContain(clearingColor);
	expect(clearingDescription.length).toBeLessThanOrEqual(100);
});

it("prints untrusted file names without control characters", () => {
	const name = `.github/workflows/a\u001b[2J\nPlan 0000.yml`;
	const preview = renderPlan(plan(project({ [name]: "" })));
	expect(preview).toContain("a\\u001b[2J\\u000aPlan 0000.yml");
	expect(preview).not.toContain("\u001b");
	expect(preview.match(/^Plan /gm)).toHaveLength(1);
});

it("renders a preview naming each change, its owner and conflicts", () => {
	const preview = renderPlan(
		plan(project({ [lockPath]: "theirs" }), "autonomyLevel: 2"),
	);
	expect(preview).toContain("Mode: adoption");
	expect(preview).toContain("create    .factory/config.yml (project)");
	expect(preview).toContain("+autonomyLevel: 2");
	expect(preview).toContain(
		"conflict  .factory/factory.lock (project): Exists and was not created by the factory",
	);
	expect(preview).toContain('"revision": "558baad');
	expect(preview).not.toContain("theirs");
	expect(preview).toContain("1 conflict to resolve before applying");
});
