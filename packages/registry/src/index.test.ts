import {
	cpSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { registry, resolve } from "./index.js";

it("loads the reference team and resolves planning dependencies", () => {
	const team = registry(process.cwd());
	expect(team.agents).toHaveLength(12);
	expect(team.agents.find((a) => a.id === "architect")?.skills).toEqual(
		expect.arrayContaining(["grilling", "domain-modeling", "grill-with-docs"]),
	);
});
it("loads shared dependencies once", () =>
	expect(resolve(["a", "b"], new Set(["a", "b"]), { a: ["b"] })).toEqual([
		"b",
		"a",
	]));
it("rejects a missing dependency", () =>
	expect(() => resolve(["a"], new Set(["a"]), { a: ["b"] })).toThrow(
		"Missing skill: b",
	));
it("rejects a cycle", () =>
	expect(() => resolve(["a"], new Set(["a"]), { a: ["a"] })).toThrow(
		"Circular",
	));

it("rejects duplicate pinned skills", () => {
	const root = fixture();
	const lock = JSON.parse(
		readFileSync(join(root, ".factory/factory.lock"), "utf8"),
	);
	lock.skills.push(lock.skills[0]);
	writeFileSync(join(root, ".factory/factory.lock"), JSON.stringify(lock));
	expect(() => registry(root)).toThrow(/duplicate/i);
});

const roots: string[] = [];
function fixture() {
	const root = mkdtempSync(join(tmpdir(), "factory-registry-"));
	roots.push(root);
	for (const dir of [".factory", ".agents", "agents", "teams", "vendor"]) {
		cpSync(dir, join(root, dir), { recursive: true });
	}
	return root;
}
afterEach(() => {
	for (const root of roots.splice(0))
		rmSync(root, { recursive: true, force: true });
});

it.each([
	{ source: "untrusted/library" },
	{ revision: "main" },
	{ unexpected: true },
])("rejects invalid lock metadata %j", (change) => {
	const root = fixture();
	const path = join(root, ".factory/factory.lock");
	writeFileSync(
		path,
		JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), ...change }),
	);
	expect(() => registry(root)).toThrow();
});

it.each([
	[".agents/skills/tdd/SKILL.md", "description: ", "description: '' # "],
	[
		".agents/skills/implement/SKILL.md",
		"disable-model-invocation: true",
		"disable-model-invocation: invalid",
	],
	["agents/react/AGENT.md", "name: React Engineer", "name: '   '"],
	[
		"agents/react/AGENT.md",
		"tasks: [implement,review]",
		"tasks: [implement,implement]",
	],
	[
		"teams/fullstack-typescript/team.yml",
		"id: fullstack-typescript",
		"id: other",
	],
])("rejects malformed manifest %s", (file, from, to) => {
	const root = fixture();
	const path = join(root, file);
	writeFileSync(path, readFileSync(path, "utf8").replace(from, to));
	expect(() => registry(root)).toThrow();
});

it("resolves a diamond in declared dependency order, once", () => {
	expect(
		resolve(["a", "c", "a"], new Set(["a", "b", "c", "d"]), {
			a: ["b", "c"],
			b: ["d"],
			c: ["d"],
		}),
	).toEqual(["d", "b", "c", "a"]);
});

it("rejects indirect cycles", () => {
	expect(() =>
		resolve(["a"], new Set(["a", "b", "c"]), { a: ["b"], b: ["c"], c: ["a"] }),
	).toThrow(/Circular/);
});

it("does not mistake a prototype property for a dependency", () => {
	expect(resolve(["constructor"], new Set(["constructor"]), {})).toEqual([
		"constructor",
	]);
});

it("rejects a lock claiming a different revision from the vendored snapshot", () => {
	const root = fixture();
	const path = join(root, ".factory/factory.lock");
	writeFileSync(
		path,
		JSON.stringify({
			...JSON.parse(readFileSync(path, "utf8")),
			revision: "0".repeat(40),
		}),
	);
	expect(() => registry(root)).toThrow(/revision/i);
});

it("rejects valid-looking but modified pinned skill content", () => {
	const root = fixture();
	const path = join(root, ".agents/skills/tdd/tests.md");
	writeFileSync(path, "Unverified replacement instructions");
	expect(() => registry(root)).toThrow(/integrity/i);
});

it("rejects unresolved YAML tags even when values look valid", () => {
	const root = fixture();
	const path = join(root, "agents/react/AGENT.md");
	writeFileSync(
		path,
		readFileSync(path, "utf8").replace(
			"name: React Engineer",
			"name: !unsupported React Engineer",
		),
	);
	expect(() => registry(root)).toThrow(/YAML/i);
});

it("rejects agent references to unpinned skills with the missing name", () => {
	const root = fixture();
	const path = join(root, "agents/react/AGENT.md");
	writeFileSync(
		path,
		readFileSync(path, "utf8").replace(
			"skills: [implement,tdd,code-review]",
			"skills: [not-pinned]",
		),
	);
	expect(() => registry(root)).toThrow("Missing skill: not-pinned");
});

it("rejects missing vendored skill files", () => {
	const root = fixture();
	rmSync(join(root, ".agents/skills/tdd/tests.md"));
	expect(() => registry(root)).toThrow(/integrity/i);
});
