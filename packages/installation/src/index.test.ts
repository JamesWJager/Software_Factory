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
import { digest, planInstallation, renderPlan } from "./index.js";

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
		projectRoot,
		...(yaml === undefined ? {} : { choices: parseProjectConfig(yaml) }),
		...(resources ? { resources: resources as never } : {}),
	});
const file = (result: ReturnType<typeof plan>, path: string) =>
	result.files.find((f) => f.path === path);
const configPath = ".factory/config.yml";
const lockPath = ".factory/factory.lock";
/** What applying the plan would leave behind, with the factory's record of it. */
function installed(yaml: string) {
	const files = plan(project(), yaml).files;
	return {
		...Object.fromEntries(files.map((f) => [f.path, f.content])),
		".factory/installation.json": JSON.stringify({
			version: 1,
			files: files.map((f) => ({ path: f.path, digest: digest(f.content) })),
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
	]);
	expect(parseProjectConfig(file(result, configPath)?.content ?? "")).toEqual(
		parseProjectConfig("autonomyLevel: 2"),
	);
	expect(result.conflicts).toEqual([]);
	expect(result.project.technologies.map((t) => t.name)).toContain("react");
});

it("pins the exact team, agent and skill revisions it selected", () => {
	const lock = JSON.parse(file(plan(project(), "{}"), lockPath)?.content ?? "");
	expect(lock).toMatchObject({
		version: 1,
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
	]);
});

it("updates files the factory wrote and nobody edited", () => {
	const result = plan(project(installed("{}")), "autonomyLevel: 3");
	expect(file(result, configPath)).toMatchObject({ action: "update" });
	expect(file(result, configPath)?.diff).toContain("-autonomyLevel: 1");
	expect(file(result, configPath)?.diff).toContain("+autonomyLevel: 3");
});

it("keeps an owner's edited configuration unless other choices are given", () => {
	const files = installed("{}");
	const edited = "# Ours\nautonomyLevel: 2\n";
	const root = project({ ...files, [configPath]: edited });
	expect(file(plan(root), configPath)).toMatchObject({
		action: "unchanged",
		content: edited,
	});
	const other = plan(root, "autonomyLevel: 3");
	expect(file(other, configPath)).toMatchObject({
		action: "conflict",
		reason: "Edited since the factory wrote it",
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

it("treats a file the owner deleted after installation as their edit", () => {
	const { [lockPath]: _, ...files } = installed("{}");
	expect(file(plan(project(files), "{}"), lockPath)).toMatchObject({
		action: "conflict",
		reason: "Deleted since the factory wrote it",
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
		"credentials: {providerSecret: CLAUDE_KEY, appPrivateKeySecret: APP_KEY}",
	);
	expect(resources).toContainEqual(
		expect.objectContaining({
			kind: "label",
			name: "needs-triage",
			action: "unverified",
		}),
	);
	expect(resources.filter((r) => r.kind === "secret")).toEqual([
		expect.objectContaining({ name: "APP_KEY", action: "manual" }),
		expect.objectContaining({ name: "CLAUDE_KEY", action: "manual" }),
	]);
});

it("creates only missing labels and leaves existing ones to their owner", () => {
	const { resources } = plan(project(), "{}", {
		labels: [{ name: "Blocked", description: "Ours" }],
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
	for (const record of ["{", '{"version":2,"files":[]}'])
		expect(() =>
			plan(project({ ".factory/installation.json": record }), "{}"),
		).toThrow("Invalid installation manifest");
});

it("renders a preview naming each change, its owner and conflicts", () => {
	const preview = renderPlan(
		plan(project({ [lockPath]: "theirs" }), "autonomyLevel: 2"),
	);
	expect(preview).toContain("create    .factory/config.yml (project)");
	expect(preview).toContain("+autonomyLevel: 2");
	expect(preview).toContain(
		"conflict  .factory/factory.lock: Exists and was not created by the factory",
	);
	expect(preview).toContain("1 conflict to resolve before applying");
});
