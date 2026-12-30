import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";
import { z } from "zod";

const id = z.string().regex(/^[a-z][a-z0-9-]*$/);
const ids = z
	.array(id)
	.min(1)
	.refine((values) => new Set(values).size === values.length, "Duplicate ID");
const nonblank = z.string().trim().min(1);
const agent = z.strictObject({
	id,
	name: nonblank,
	version: z.string().regex(/^\d+\.\d+\.\d+$/),
	tasks: ids,
	skills: ids,
	capabilities: ids,
});
const dependencies: Record<string, string[]> = {
	"grill-with-docs": ["grilling", "domain-modeling"],
	implement: ["tdd", "code-review"],
	tdd: ["codebase-design"],
	triage: ["grilling", "domain-modeling"],
	"improve-codebase-architecture": [
		"codebase-design",
		"grilling",
		"domain-modeling",
	],
	retro: ["writing-for-agents"],
};
export function resolve(
	names: string[],
	available: Set<string>,
	edges = dependencies,
) {
	const done = new Set<string>(),
		active = new Set<string>();
	function visit(name: string) {
		if (done.has(name)) return;
		if (!available.has(name)) throw Error(`Missing skill: ${name}`);
		if (active.has(name)) throw Error(`Circular skill dependency: ${name}`);
		active.add(name);
		for (const next of Object.hasOwn(edges, name) ? (edges[name] ?? []) : [])
			visit(next);
		active.delete(name);
		done.add(name);
	}
	for (const name of names) visit(name);
	return [...done];
}
export function registry(root: string) {
	const read = (path: string) => readFileSync(join(root, path), "utf8");
	function metadata(path: string) {
		const header = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(read(path))?.[1];
		if (!header) throw Error(`Missing frontmatter: ${path}`);
		return parse(header);
	}
	const lock = z
		.strictObject({
			source: z.literal("mattpocock/skills"),
			revision: z.string().regex(/^[a-f0-9]{40}$/),
			skills: ids,
		})
		.parse(JSON.parse(read(".factory/factory.lock")));
	const skills = new Set(lock.skills);
	for (const name of skills) {
		const data = z
			.strictObject({
				name: id,
				description: nonblank,
				"disable-model-invocation": z.boolean().optional(),
				metadata: z
					.record(
						z.string(),
						z.union([nonblank, z.record(z.string(), nonblank)]),
					)
					.optional(),
			})
			.parse(metadata(`.agents/skills/${name}/SKILL.md`));
		if (data.name !== name) throw Error(`Skill name mismatch: ${name}`);
	}
	resolve(lock.skills, skills);
	const team = z
		.strictObject({ id, agents: ids })
		.parse(parse(read("teams/fullstack-typescript/team.yml")));
	if (team.id !== "fullstack-typescript") throw Error("Team ID mismatch");
	const agents = team.agents.map((name) => {
		const member = agent.parse(metadata(`agents/${name}/AGENT.md`));
		if (member.id !== name) throw Error(`Agent ID mismatch: ${name}`);
		return { ...member, skills: resolve(member.skills, skills) };
	});
	for (const name of readdirSync(join(root, "agents")))
		if (!team.agents.includes(name)) throw Error(`Unregistered agent: ${name}`);
	return {
		team: team.id,
		agents,
		skills: skills.size,
		revision: lock.revision,
	};
}
