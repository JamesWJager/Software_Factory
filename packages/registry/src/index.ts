import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join, posix } from "node:path";
import { parseDocument } from "yaml";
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
	extends: ids.optional(),
	bundles: ids.optional(),
	skills: ids.optional(),
	capabilities: ids,
});
const bundlesSchema = z.record(
	id,
	z.strictObject({ requires: ids.optional(), skills: ids }),
);
function parseManifest(text: string, path: string): unknown {
	const document = parseDocument(text);
	if (document.errors.length || document.warnings.length)
		throw Error(`Invalid YAML: ${path}`);
	return document.toJS({ maxAliasCount: 0 });
}

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const provenanceSchema = z.strictObject({
	source: z.literal("mattpocock/skills"),
	revision: z.string().regex(/^[a-f0-9]{40}$/),
	skills: z.record(id, z.record(z.string(), digest)),
});

function skillFiles(root: string, directory = ""): Record<string, string> {
	const hashes: Record<string, string> = Object.create(null);
	for (const entry of readdirSync(join(root, directory), {
		withFileTypes: true,
	})) {
		const path = posix.join(directory, entry.name);
		if (entry.isDirectory()) Object.assign(hashes, skillFiles(root, path));
		else if (entry.isFile())
			hashes[path] = createHash("sha256")
				.update(readFileSync(join(root, path)))
				.digest("hex");
		else throw Error(`Invalid pinned skill file: ${path}`);
	}
	return hashes;
}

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
	kind = "skill",
) {
	const done = new Set<string>(),
		active = new Set<string>();
	function visit(name: string, requiredBy?: string) {
		if (done.has(name)) return;
		if (!available.has(name))
			throw Error(
				`Missing ${kind}: ${name}${requiredBy ? ` (required by ${requiredBy})` : ""}`,
			);
		if (active.has(name)) {
			const path = [...active];
			const cycle = [...path.slice(path.indexOf(name)), name].join(" -> ");
			throw Error(`Circular ${kind} dependency: ${cycle}`);
		}
		active.add(name);
		for (const next of Object.hasOwn(edges, name) ? (edges[name] ?? []) : [])
			visit(next, name);
		active.delete(name);
		done.add(name);
	}
	for (const name of names) visit(name);
	return [...done];
}
export function registry(root: string) {
	const read = (path: string) => readFileSync(join(root, path), "utf8");
	function metadata(path: string) {
		if (!lstatSync(join(root, path)).isFile())
			throw Error(`Invalid manifest: ${path}`);
		const header = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(read(path))?.[1];
		if (!header) throw Error(`Missing frontmatter: ${path}`);
		return parseManifest(header, path);
	}
	function validate<T>(schema: z.ZodType<T>, input: unknown, path: string): T {
		const result = schema.safeParse(input);
		if (!result.success) {
			const fields = result.error.issues.map(
				(issue) =>
					`${issue.path.join(".") || "root"} (${issue.code === "custom" ? "Duplicate ID" : issue.code})`,
			);
			throw Error(`Invalid manifest ${path}: ${fields.join(", ")}`);
		}
		return result.data;
	}
	const lockSchema = z.strictObject({
		source: z.literal("mattpocock/skills"),
		revision: z.string().regex(/^[a-f0-9]{40}$/),
		skills: ids,
	});
	const lock = validate(
		lockSchema,
		JSON.parse(read(".factory/factory.lock")),
		".factory/factory.lock",
	);
	const skills = new Set(lock.skills);
	const provenance = provenanceSchema.parse(
		JSON.parse(read("vendor/mattpocock/provenance.json")),
	);
	if (provenance.revision !== lock.revision)
		throw Error("Pinned revision does not match vendored snapshot");
	if (
		Object.keys(provenance.skills).length !== skills.size ||
		lock.skills.some((name) => !Object.hasOwn(provenance.skills, name))
	)
		throw Error("Pinned skills do not match vendored snapshot");
	for (const path of [".agents", ".agents/skills"]) {
		if (!lstatSync(join(root, path)).isDirectory())
			throw Error("Invalid pinned skill directory");
	}
	for (const name of skills) {
		const directory = join(root, ".agents/skills", name);
		if (!lstatSync(directory).isDirectory())
			throw Error(`Invalid pinned skill directory: ${name}`);
		const skillPath = `.agents/skills/${name}/SKILL.md`;
		const skillSchema = z.strictObject({
			name: id,
			description: nonblank,
			"disable-model-invocation": z.boolean().optional(),
			metadata: z
				.record(z.string(), z.union([nonblank, z.record(z.string(), nonblank)]))
				.optional(),
		});
		const data = validate(skillSchema, metadata(skillPath), skillPath);
		if (data.name !== name) throw Error(`Skill name mismatch: ${name}`);
		const actual = skillFiles(directory);
		const expected = provenance.skills[name] ?? {};
		if (
			Object.keys(actual).length !== Object.keys(expected).length ||
			Object.keys(actual).some(
				(path) =>
					!Object.hasOwn(expected, path) || actual[path] !== expected[path],
			)
		)
			throw Error(`Pinned skill integrity mismatch: ${name}`);
	}
	resolve(lock.skills, skills);
	const bundlePath = "skills/bundles.yml";
	const bundles = new Map(
		Object.entries(
			validate(
				bundlesSchema,
				parseManifest(read(bundlePath), bundlePath),
				bundlePath,
			),
		),
	);
	const bundleRequirements = Object.fromEntries(
		[...bundles].map(([name, bundle]) => [name, bundle.requires ?? []]),
	);
	const bundleSkills = (names: string[]) =>
		resolve(
			names,
			new Set(bundles.keys()),
			bundleRequirements,
			"skill bundle",
		).flatMap((name) => bundles.get(name)?.skills ?? []);
	// Validate every bundle, including those no agent uses yet.
	resolve(bundleSkills([...bundles.keys()]), skills);
	const teamPath = "teams/fullstack-typescript/team.yml";
	const team = validate(
		z.strictObject({ id, agents: ids }),
		parseManifest(read(teamPath), teamPath),
		teamPath,
	);
	if (team.id !== "fullstack-typescript") throw Error("Team ID mismatch");
	const definitions = team.agents.map((name) => {
		const path = `agents/${name}/AGENT.md`;
		const member = validate(agent, metadata(path), path);
		if (member.id !== name) throw Error(`Agent ID mismatch: ${name}`);
		return member;
	});
	const definitionById = new Map(definitions.map((a) => [a.id, a]));
	const parents = Object.fromEntries(
		definitions.map((a) => [a.id, a.extends ?? []]),
	);
	const agents = definitions.map((member) => {
		// Ancestors come first, so specialists refine the guidance they inherit.
		// Tasks stay as declared: inherited expertise never grants extra work.
		const lineage = resolve(
			[member.id],
			new Set(definitionById.keys()),
			parents,
			"agent",
		).flatMap((name) => definitionById.get(name) ?? []);
		const memberSkills = resolve(
			lineage.flatMap((a) => [
				...bundleSkills(a.bundles ?? []),
				...(a.skills ?? []),
			]),
			skills,
		);
		if (!memberSkills.length) throw Error(`Agent has no skills: ${member.id}`);
		return {
			...member,
			capabilities: [...new Set(lineage.flatMap((a) => a.capabilities))],
			skills: memberSkills,
		};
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
