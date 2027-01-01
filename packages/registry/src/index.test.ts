import {
	cpSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { registry, resolve } from "./index.js";

const pinnedSkillsPath = "vendor/mattpocock/pinned-skills.json";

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
	editPinned(root, ({ skills }) => skills.push(skills[0] ?? ""));
	expect(() => registry(root)).toThrow(/duplicate/i);
});

const roots: string[] = [];
function fixture() {
	const root = mkdtempSync(join(tmpdir(), "factory-registry-"));
	roots.push(root);
	for (const dir of [".agents", "agents", "skills", "teams", "vendor"]) {
		cpSync(dir, join(root, dir), { recursive: true });
	}
	return root;
}
function editPinned(
	root: string,
	edit: (pinned: { revision: string; skills: string[] }) => unknown,
) {
	const path = join(root, pinnedSkillsPath);
	const pinned = JSON.parse(readFileSync(path, "utf8"));
	edit(pinned);
	writeFileSync(path, JSON.stringify(pinned));
}
afterEach(() => {
	for (const root of roots.splice(0))
		rmSync(root, { recursive: true, force: true });
});

it.each([
	{ source: "untrusted/library" },
	{ revision: "main" },
	{ unexpected: true },
])("rejects an invalid list of pinned skills %j", (change) => {
	const root = fixture();
	editPinned(root, (pinned) => Object.assign(pinned, change));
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

it("rejects a list claiming a different revision from the vendored snapshot", () => {
	const root = fixture();
	editPinned(root, (pinned) => {
		pinned.revision = "0".repeat(40);
	});
	expect(() => registry(root)).toThrow(/revision/i);
});

it("rejects valid-looking but modified pinned skill content", () => {
	const root = fixture();
	const path = join(root, ".agents/skills/tdd/tests.md");
	writeFileSync(path, "Unverified replacement instructions");
	expect(() => registry(root)).toThrow(/integrity/i);
});

it.each<[string, (root: string) => void, RegExp]>([
	[
		"whose folder is missing",
		(root) => rmSync(join(root, ".agents/skills/tdd"), { recursive: true }),
		/no such file.*tdd/,
	],
	[
		"with a file too many",
		(root) => writeFileSync(join(root, ".agents/skills/tdd/more.md"), "More"),
		/integrity mismatch: tdd/,
	],
	[
		"missing from the list",
		(root) => editPinned(root, ({ skills }) => skills.pop()),
		/do not match/,
	],
	[
		"on the list that is not in the snapshot",
		(root) => editPinned(root, ({ skills }) => skills.push("another")),
		/do not match/,
	],
	[
		"in a folder of its own that is not on the list",
		(root) =>
			cpSync(join(root, ".agents/skills/tdd"), join(root, ".agents/skills/x"), {
				recursive: true,
			}),
		/not on the list of pinned skills: x/,
	],
])("rejects a bundled skill %s", (_, change, message) => {
	const root = fixture();
	change(root);
	expect(() => registry(root)).toThrow(message);
});

it("loads the same factory after Git changed the line endings, as on Windows", () => {
	const root = fixture();
	for (const path of readdirSync(root, { recursive: true, encoding: "utf8" }))
		if (statSync(join(root, path)).isFile()) {
			const text = readFileSync(join(root, path), "latin1");
			writeFileSync(join(root, path), text.replace(/\r?\n/g, "\r\n"), "latin1");
		}
	expect(registry(root)).toEqual(registry(process.cwd()));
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

function defineAgent(root: string, id: string, fields: string) {
	writeFileSync(
		join(root, `agents/${id}/AGENT.md`),
		`---\nid: ${id}\nname: ${id}\nversion: 0.1.0\n${fields}\n---\n\n# ${id}\n`,
	);
}
function inspect(root: string, id: string) {
	return registry(root).agents.find((a) => a.id === id);
}

it("inherits skills and capabilities from ancestors before its own, once, but never tasks", () => {
	const root = fixture();
	defineAgent(
		root,
		"typescript",
		"capabilities: [typescript]\ntasks: [implement,review]\nskills: [grilling]",
	);
	defineAgent(
		root,
		"react",
		"extends: [typescript]\ncapabilities: [react]\ntasks: [implement]\nskills: [pr]",
	);
	defineAgent(
		root,
		"css",
		"extends: [typescript]\ncapabilities: [css]\ntasks: [implement]\nskills: [wizard,pr]",
	);
	defineAgent(
		root,
		"nextjs",
		"extends: [react,css]\ncapabilities: [nextjs,react]\ntasks: [review]\nskills: [retro,grilling]",
	);
	expect(inspect(root, "nextjs")).toMatchObject({
		capabilities: ["typescript", "react", "css", "nextjs"],
		tasks: ["review"],
		skills: ["grilling", "pr", "wizard", "writing-for-agents", "retro"],
	});
});

const base = "capabilities: [any]\ntasks: [review]";

it("rejects an agent that resolves to no skills", () => {
	const root = fixture();
	defineAgent(root, "react", base);
	expect(() => registry(root)).toThrow("Agent has no skills: react");
});

it("rejects a missing parent and names the agent that requires it", () => {
	const root = fixture();
	defineAgent(root, "react", `${base}\nextends: [absent]\nskills: [pr]`);
	expect(() => registry(root)).toThrow(
		"Missing agent: absent (required by react)",
	);
});

it("rejects circular inheritance and shows the cycle", () => {
	const root = fixture();
	defineAgent(root, "react", `${base}\nextends: [nextjs]\nskills: [pr]`);
	defineAgent(root, "nextjs", `${base}\nextends: [react]\nskills: [pr]`);
	expect(() => registry(root)).toThrow(
		/Circular agent dependency: (react -> nextjs -> react|nextjs -> react -> nextjs)$/,
	);
});

function defineBundles(root: string, text: string) {
	writeFileSync(join(root, "skills/bundles.yml"), text);
}

it("expands inherited and own bundles before individual skills, once", () => {
	const root = fixture();
	defineBundles(
		root,
		`authoring:
  requires: [shared]
  skills: [retro]
shared:
  skills: [wizard, grilling]
checking:
  requires: [shared]
  skills: [pr, grilling]
`,
	);
	defineAgent(root, "react", `${base}\nbundles: [authoring]`);
	defineAgent(
		root,
		"nextjs",
		`${base}\nextends: [react]\nbundles: [checking]\nskills: [to-spec,wizard]`,
	);
	// Members of the shipped team may name bundles this fixture replaced.
	for (const id of ["typescript", "database", "general"])
		defineAgent(root, id, `${base}\nskills: [pr]`);
	expect(inspect(root, "nextjs")?.skills).toEqual([
		"wizard",
		"grilling",
		"writing-for-agents",
		"retro",
		"pr",
		"to-spec",
	]);
});

it("rejects an agent reference to a missing bundle", () => {
	const root = fixture();
	defineAgent(root, "react", `${base}\nbundles: [absent]`);
	expect(() => registry(root)).toThrow("Missing skill bundle: absent");
});

it.each([
	[
		"a missing required bundle",
		"unused: {requires: [absent], skills: [pr]}",
		"Missing skill bundle: absent (required by unused)",
	],
	[
		"a circular bundle",
		"unused: {requires: [other], skills: [pr]}\nother: {requires: [unused], skills: [pr]}",
		"Circular skill bundle dependency: unused -> other -> unused",
	],
	[
		"an unpinned skill",
		"unused: {skills: [not-pinned]}",
		"Missing skill: not-pinned",
	],
	[
		"an unknown field",
		"unused: {skills: [pr], permissions: [write]}",
		"Invalid manifest skills/bundles.yml",
	],
])("rejects %s even when no agent uses the bundle", (_, text, message) => {
	const root = fixture();
	const path = join(root, "skills/bundles.yml");
	defineBundles(root, `${readFileSync(path, "utf8")}${text}\n`);
	expect(() => registry(root)).toThrow(message);
});
