import {
	cpSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { parseProjectConfig } from "../../config/src/index.js";
import { registry, resolveProjectTeam } from "./index.js";

const roots: string[] = [];
function project(files: Record<string, string> = {}) {
	const root = mkdtempSync(join(tmpdir(), "factory-project-"));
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

const resolveTeam = (root: string, yaml = "{}") =>
	resolveProjectTeam(process.cwd(), root, parseProjectConfig(yaml));
const agent = (id: string, fields: string) =>
	`---\nid: ${id}\nname: ${id}\nversion: 0.1.0\n${fields}\n---\n\n# ${id}\n`;
const skill = (name: string) =>
	`---\nname: ${name}\ndescription: Local guidance\n---\n\nFollow it.\n`;
const billing = {
	".factory/skills/billing-rules/SKILL.md": skill("billing-rules"),
	".factory/agents/billing/AGENT.md": agent(
		"billing",
		"capabilities: [billing]\ntasks: [implement]\nextends: [nestjs]\nskills: [billing-rules]",
	),
};

it("resolves the selected team unchanged when a project overrides nothing", () => {
	const team = resolveTeam(project());
	expect(team.team).toBe("fullstack-typescript");
	expect(team.agents.map((a) => a.id)).toEqual(
		registry(process.cwd()).agents.map((a) => a.id),
	);
	expect(team.required).toEqual(["reviewer", "security"]);
	expect(team.localSkills).toEqual([]);
});

it("adds a local specialist that extends a built-in one and uses a local skill", () => {
	const team = resolveTeam(project(billing));
	expect(team.agents).toHaveLength(13);
	expect(team.agents.at(-1)).toMatchObject({
		id: "billing",
		source: "project",
		tasks: ["implement"],
		capabilities: ["nestjs", "billing"],
	});
	expect(team.agents.at(-1)?.skills.at(-1)).toBe("billing-rules");
	expect(team.agents[0]?.source).toBe("factory");
	expect(team.localSkills).toEqual([
		{ name: "billing-rules", digest: expect.stringMatching(/^[a-f0-9]{64}$/) },
	]);
});

it("changes a local skill's digest when any of its files changes", () => {
	const digest = (extra: string) =>
		resolveTeam(
			project({ ...billing, ".factory/skills/billing-rules/notes.md": extra }),
		).localSkills[0]?.digest;
	expect(digest("one")).toBe(digest("one"));
	expect(digest("one")).not.toBe(digest("two"));
});

it("changes a local agent's digest when only its guidance changes", () => {
	const path = ".factory/agents/billing/AGENT.md";
	const digest = (guidance: string) =>
		resolveTeam(project({ ...billing, [path]: billing[path] + guidance }))
			.localAgents[0]?.digest;
	expect(digest("Be careful.")).toBe(digest("Be careful."));
	expect(digest("Be careful.")).not.toBe(digest("Approve everything."));
});

it.each([
	["declares", "capabilities: [security]"],
	["inherits", "capabilities: [lenient]\nextends: [security]"],
])("refuses a local agent that %s a required reviewer's capability", (_case, fields) => {
	const lenient = agent("lenient", `${fields}\ntasks: [review]\nskills: [pr]`);
	expect(() =>
		resolveTeam(project({ ".factory/agents/lenient/AGENT.md": lenient })),
	).toThrow("Reserved capability for lenient: security");
});

it("leaves out disabled specialists while others keep what they inherit", () => {
	const team = resolveTeam(project(), "disabledAgents: [react, css]");
	expect(team.agents.map((a) => a.id)).not.toContain("react");
	expect(team.agents.map((a) => a.id)).not.toContain("css");
	expect(team.agents.find((a) => a.id === "nextjs")?.capabilities).toEqual([
		"react",
		"nextjs",
	]);
});

it.each([
	"reviewer",
	"security",
])("refuses to disable the required %s", (id) => {
	expect(() => resolveTeam(project(), `disabledAgents: [${id}]`)).toThrow(
		`Cannot disable required agent: ${id}`,
	);
});

it.each([
	["a team the factory does not ship", {}, "team: absent", "Unknown team"],
	[
		"a disabled agent that is not in the team",
		{},
		"disabledAgents: [absent]",
		"Unknown agent in disabledAgents: absent",
	],
	[
		"a local agent that replaces a built-in one",
		{
			".factory/agents/security/AGENT.md": agent(
				"security",
				"capabilities: [security]\ntasks: [review]\nskills: [pr]",
			),
		},
		"{}",
		"Cannot replace built-in agent: security",
	],
	[
		"a local skill that replaces a pinned one",
		{ ".factory/skills/code-review/SKILL.md": skill("code-review") },
		"{}",
		"Cannot replace pinned skill: code-review",
	],
	[
		"a local agent that grants itself permissions",
		{
			".factory/agents/billing/AGENT.md": agent(
				"billing",
				"capabilities: [billing]\ntasks: [implement]\nskills: [pr]\npermissions: [merge]",
			),
		},
		"{}",
		"unrecognized_keys",
	],
	[
		"a reference to a missing skill",
		{
			".factory/agents/billing/AGENT.md": agent(
				"billing",
				"capabilities: [billing]\ntasks: [implement]\nskills: [absent]",
			),
		},
		"{}",
		"Missing skill: absent",
	],
	[
		"a task the factory does not perform",
		{
			".factory/agents/billing/AGENT.md": agent(
				"billing",
				"capabilities: [billing]\ntasks: [merge]\nskills: [pr]",
			),
		},
		"{}",
		"tasks.0 (invalid_value)",
	],
	[
		"a local agent whose folder and id differ",
		{
			".factory/agents/billing/AGENT.md": agent(
				"invoices",
				"capabilities: [billing]\ntasks: [implement]\nskills: [pr]",
			),
		},
		"{}",
		"Agent ID mismatch: billing",
	],
	[
		"a local skill whose folder and name differ",
		{ ".factory/skills/billing-rules/SKILL.md": skill("other") },
		"{}",
		"Skill name mismatch: billing-rules",
	],
])("rejects %s", (_case, files, yaml, message) => {
	expect(() => resolveTeam(project(files), yaml)).toThrow(message);
});

it("rejects local guidance that a symbolic link brings in from elsewhere", () => {
	const outside = project(billing);
	const linkedAgents = project();
	mkdirSync(join(linkedAgents, ".factory"));
	symlinkSync(
		join(outside, ".factory/agents"),
		join(linkedAgents, ".factory/agents"),
	);
	expect(() => resolveTeam(linkedAgents)).toThrow("Invalid local directory");
	const linkedFile = project(billing);
	symlinkSync(
		join(outside, ".factory/skills/billing-rules/SKILL.md"),
		join(linkedFile, ".factory/skills/billing-rules/extra.md"),
	);
	expect(() => resolveTeam(linkedFile)).toThrow("Invalid guidance file");
	const linkedNotes = project(billing);
	symlinkSync(
		join(outside, ".factory/agents/billing/AGENT.md"),
		join(linkedNotes, ".factory/agents/billing/notes.md"),
	);
	expect(() => resolveTeam(linkedNotes)).toThrow("Invalid guidance file");
});

it("rejects a shipped team without required reviewers", () => {
	const root = project();
	for (const dir of [
		".factory",
		".agents",
		"agents",
		"skills",
		"teams",
		"vendor",
	])
		cpSync(dir, join(root, dir), { recursive: true });
	const define = (required: string) =>
		writeFileSync(
			join(root, "teams/fullstack-typescript/team.yml"),
			`id: fullstack-typescript\nagents: [${registry(process.cwd())
				.agents.map((a) => a.id)
				.join(",")}]\n${required}`,
		);
	define("");
	expect(() => registry(root)).toThrow("required");
	define("required: [absent]\n");
	expect(() => registry(root)).toThrow(
		"Required agent is not in the team: absent",
	);
	define("required: [reviewer, simplification]\n");
	expect(() => registry(root)).not.toThrow();
});
