import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, posix } from "node:path";
import { parseDocument } from "yaml";
import { z } from "zod";
import { defaultTeam, type ProjectConfig } from "../../config/src/index.js";

const id = z.string().regex(/^[a-z][a-z0-9-]*$/);
const ids = z
	.array(id)
	.min(1)
	.refine((values) => new Set(values).size === values.length, "Duplicate ID");
const nonblank = z.string().trim().min(1);
const tasks = z
	.array(z.enum(["plan", "implement", "review", "diagnose"]))
	.min(1)
	.refine((values) => new Set(values).size === values.length, "Duplicate ID");
const agent = z.strictObject({
	id,
	name: nonblank,
	version: z.string().regex(/^\d+\.\d+\.\d+$/),
	tasks,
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

/**
 * The SHA-256 digest of a text file. Git for Windows changes the line endings of
 * a checkout by default, and the same text has to give the same digest there.
 */
function fileDigest(path: string) {
	return (
		createHash("sha256")
			// Latin-1 keeps every other byte as it is.
			.update(readFileSync(path, "latin1").replaceAll("\r\n", "\n"), "latin1")
			.digest("hex")
	);
}

/** The digest of every file below a folder of guidance. */
function guidanceFiles(root: string, directory = ""): Record<string, string> {
	const hashes: Record<string, string> = Object.create(null);
	for (const entry of readdirSync(join(root, directory), {
		withFileTypes: true,
	})) {
		const path = posix.join(directory, entry.name);
		if (entry.isDirectory()) Object.assign(hashes, guidanceFiles(root, path));
		else if (entry.isFile()) hashes[path] = fileDigest(join(root, path));
		else throw Error(`Invalid guidance file: ${path}`);
	}
	return hashes;
}

function guidanceDigest(files: Record<string, string>) {
	return createHash("sha256")
		.update(JSON.stringify(Object.entries(files).sort()))
		.digest("hex");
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
type AgentDefinition = z.infer<typeof agent>;

const skillSchema = z.strictObject({
	name: id,
	description: nonblank,
	"disable-model-invocation": z.boolean().optional(),
	metadata: z
		.record(z.string(), z.union([nonblank, z.record(z.string(), nonblank)]))
		.optional(),
});
const teamSchema = z.strictObject({ id, agents: ids, required: ids });
const pinnedSchema = z.strictObject({
	source: z.literal("mattpocock/skills"),
	revision: z.string().regex(/^[a-f0-9]{40}$/),
	skills: ids,
});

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

const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/;

function metadata(root: string, path: string) {
	if (!lstatSync(join(root, path)).isFile())
		throw Error(`Invalid manifest: ${path}`);
	const text = readFileSync(join(root, path), "utf8");
	const header = frontmatter.exec(text)?.[1];
	if (!header) throw Error(`Missing frontmatter: ${path}`);
	return parseManifest(header, path);
}

function readAgent(root: string, directory: string, name: string) {
	const path = posix.join(directory, name, "AGENT.md");
	const member = validate(agent, metadata(root, path), path);
	if (member.id !== name) throw Error(`Agent ID mismatch: ${name}`);
	return member;
}

/** Validates a skill folder and returns the SHA-256 digest of each file. */
function readSkill(root: string, directory: string, name: string) {
	const path = posix.join(directory, name, "SKILL.md");
	const data = validate(skillSchema, metadata(root, path), path);
	if (data.name !== name) throw Error(`Skill name mismatch: ${name}`);
	return guidanceFiles(join(root, directory, name));
}

/** Not in .factory, because setup writes a project's own files there. */
const pinnedSkillsPath = "vendor/mattpocock/pinned-skills.json";

function loadPinnedSkills(root: string) {
	const read = (path: string) => readFileSync(join(root, path), "utf8");
	const pinned = validate(
		pinnedSchema,
		JSON.parse(read(pinnedSkillsPath)),
		pinnedSkillsPath,
	);
	const provenance = provenanceSchema.parse(
		JSON.parse(read("vendor/mattpocock/provenance.json")),
	);
	if (provenance.revision !== pinned.revision)
		throw Error("Pinned revision does not match vendored snapshot");
	if (
		Object.keys(provenance.skills).length !== pinned.skills.length ||
		pinned.skills.some((name) => !Object.hasOwn(provenance.skills, name))
	)
		throw Error("Pinned skills do not match vendored snapshot");
	for (const path of [".agents", ".agents/skills"]) {
		if (!lstatSync(join(root, path)).isDirectory())
			throw Error("Invalid pinned skill directory");
	}
	const unlisted = readdirSync(join(root, ".agents/skills"), {
		withFileTypes: true,
	}).find(
		(entry) => entry.isDirectory() && !pinned.skills.includes(entry.name),
	);
	if (unlisted)
		throw Error(`Skill is not on the list of pinned skills: ${unlisted.name}`);
	for (const name of pinned.skills) {
		if (!lstatSync(join(root, ".agents/skills", name)).isDirectory())
			throw Error(`Invalid pinned skill directory: ${name}`);
		const actual = readSkill(root, ".agents/skills", name);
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
	const skills = new Set(pinned.skills);
	resolve(pinned.skills, skills);
	return { skills, revision: pinned.revision };
}

function loadBundles(root: string, skills: Set<string>) {
	const path = "skills/bundles.yml";
	const bundles = new Map(
		Object.entries(
			validate(
				bundlesSchema,
				parseManifest(readFileSync(join(root, path), "utf8"), path),
				path,
			),
		),
	);
	const requirements = Object.fromEntries(
		[...bundles].map(([name, bundle]) => [name, bundle.requires ?? []]),
	);
	const bundleSkills = (names: string[]) =>
		resolve(
			names,
			new Set(bundles.keys()),
			requirements,
			"skill bundle",
		).flatMap((name) => bundles.get(name)?.skills ?? []);
	// Validate every bundle, including those no agent uses yet.
	resolve(bundleSkills([...bundles.keys()]), skills);
	return bundleSkills;
}

function loadTeam(root: string, name: string) {
	const path = `teams/${name}/team.yml`;
	const team = validate(
		teamSchema,
		parseManifest(readFileSync(join(root, path), "utf8"), path),
		path,
	);
	if (team.id !== name) throw Error("Team ID mismatch");
	for (const required of team.required)
		if (!team.agents.includes(required))
			throw Error(`Required agent is not in the team: ${required}`);
	return team;
}

/** The factory revision that code belongs to, wherever it was built or runs. */
export function findFactoryRoot(directory: string): string {
	if (existsSync(join(directory, "vendor/mattpocock/provenance.json")))
		return directory;
	const parent = dirname(directory);
	if (parent === directory) throw Error("Cannot find the factory registry");
	return findFactoryRoot(parent);
}

/** Everything the factory ships, read and validated from its own revision. */
function loadFactory(root: string) {
	const { skills, revision } = loadPinnedSkills(root);
	const bundleSkills = loadBundles(root, skills);
	const teams = new Map(
		readdirSync(join(root, "teams")).map((name) => [
			name,
			loadTeam(root, name),
		]),
	);
	const registered = new Set([...teams.values()].flatMap((t) => t.agents));
	const definitions = new Map(
		[...registered].map((name) => [name, readAgent(root, "agents", name)]),
	);
	for (const name of readdirSync(join(root, "agents")))
		if (!registered.has(name)) throw Error(`Unregistered agent: ${name}`);
	return { skills, revision, bundleSkills, teams, definitions };
}

function resolveAgents(
	members: string[],
	definitions: Map<string, AgentDefinition>,
	skills: Set<string>,
	bundleSkills: (names: string[]) => string[],
) {
	const parents = Object.fromEntries(
		[...definitions].map(([name, a]) => [name, a.extends ?? []]),
	);
	const available = new Set(definitions.keys());
	const define = (name: string) => definitions.get(name) ?? [];
	return members.flatMap(define).map((member) => {
		// Ancestors come first, so specialists refine the guidance they inherit.
		// Tasks stay as declared: inherited expertise never grants extra work.
		const lineage = resolve([member.id], available, parents, "agent").flatMap(
			define,
		);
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
			/** Agents whose guidance applies, ancestors first and itself last. */
			lineage: lineage.map((a) => a.id),
			capabilities: [...new Set(lineage.flatMap((a) => a.capabilities))],
			skills: memberSkills,
		};
	});
}

export function registry(root: string) {
	const factory = loadFactory(root);
	const team = factory.teams.get(defaultTeam);
	if (!team) throw Error(`Unknown team: ${defaultTeam}`);
	return {
		team: team.id,
		agents: resolveAgents(
			team.agents,
			factory.definitions,
			factory.skills,
			factory.bundleSkills,
		),
		skills: factory.skills.size,
		revision: factory.revision,
	};
}

/** Lists a project's own agents or skills, refusing links out of the project. */
function localEntries(root: string, kind: "agents" | "skills") {
	for (const path of [".factory", `.factory/${kind}`]) {
		const found = lstatSync(join(root, path), { throwIfNoEntry: false });
		if (!found) return [];
		if (!found.isDirectory()) throw Error(`Invalid local directory: ${path}`);
	}
	const entries = readdirSync(join(root, `.factory/${kind}`), {
		withFileTypes: true,
	});
	for (const entry of entries)
		if (!entry.isDirectory())
			throw Error(`Invalid local directory: .factory/${kind}/${entry.name}`);
	return entries.map((entry) => entry.name).sort();
}

/**
 * Resolves the team a project selected with its own agents and skills added.
 * A project can only add guidance or leave optional specialists out: it cannot
 * replace what the factory ships or drop the reviewers the team requires.
 * Read `projectRoot` and `config` from the trusted revision, never from the
 * proposed change.
 */
export function resolveProjectTeam(
	factoryRoot: string,
	projectRoot: string,
	config: ProjectConfig,
) {
	return loadProjectTeam(factoryRoot, projectRoot, config).resolved;
}

function loadProjectTeam(
	factoryRoot: string,
	projectRoot: string,
	config: ProjectConfig,
) {
	const factory = loadFactory(factoryRoot);
	const team = factory.teams.get(config.team);
	if (!team) throw Error(`Unknown team: ${config.team}`);
	const disabled = new Set(config.disabledAgents);
	for (const name of disabled) {
		if (!team.agents.includes(name))
			throw Error(`Unknown agent in disabledAgents: ${name}`);
		if (team.required.includes(name))
			throw Error(`Cannot disable required agent: ${name}`);
	}
	const localSkills = localEntries(projectRoot, "skills").map((name) => {
		if (factory.skills.has(name))
			throw Error(`Cannot replace pinned skill: ${name}`);
		const files = readSkill(projectRoot, ".factory/skills", name);
		return { name, digest: guidanceDigest(files) };
	});
	const localDefinitions = localEntries(projectRoot, "agents").map((name) => {
		if (factory.definitions.has(name))
			throw Error(`Cannot replace built-in agent: ${name}`);
		return readAgent(projectRoot, ".factory/agents", name);
	});
	const localAgents = localDefinitions.map(({ id: name }) => ({
		name,
		digest: guidanceDigest(
			guidanceFiles(join(projectRoot, ".factory/agents", name)),
		),
	}));
	const agents = resolveAgents(
		[...team.agents, ...localDefinitions.map((a) => a.id)].filter(
			(name) => !disabled.has(name),
		),
		new Map([
			...factory.definitions,
			...localDefinitions.map((a) => [a.id, a] as const),
		]),
		new Set([...factory.skills, ...localSkills.map((s) => s.name)]),
		factory.bundleSkills,
	).map((member) => ({
		...member,
		source: factory.definitions.has(member.id)
			? ("factory" as const)
			: ("project" as const),
	}));
	// Otherwise a local agent could stand in for a required reviewer.
	const reserved = agents
		.filter((a) => team.required.includes(a.id))
		.flatMap((a) => a.capabilities);
	for (const member of agents)
		for (const capability of member.capabilities)
			if (member.source === "project" && reserved.includes(capability))
				throw Error(`Reserved capability for ${member.id}: ${capability}`);
	const shipped = (path: string) => fileDigest(join(factoryRoot, path));
	// Includes disabled agents that others still inherit from.
	const guidance = new Set(agents.flatMap((member) => member.lineage));
	const resolved = {
		team: team.id,
		teamDigest: shipped(`teams/${team.id}/team.yml`),
		bundlesDigest: shipped("skills/bundles.yml"),
		pinnedAgents: [...factory.definitions.values()]
			.filter((a) => guidance.has(a.id))
			.map((a) => ({
				id: a.id,
				version: a.version,
				digest: shipped(`agents/${a.id}/AGENT.md`),
			})),
		required: team.required,
		agents,
		localAgents,
		localSkills,
		revision: factory.revision,
	};
	return { factory, localDefinitions, resolved };
}

/** The shipped bundles that help with each task a run can do. */
const taskBundles = {
	implement: ["implementation", "review"],
	rework: ["implementation", "review"],
	review: ["review", "improvement"],
	adjudicate: ["review", "improvement"],
};
/** What an agent has to do for its team to be given a task. */
const requiredFor = {
	implement: "implement",
	rework: "implement",
	review: "review",
	adjudicate: "review",
} as const satisfies Record<RunTask, string>;
type RunTask = keyof typeof taskBundles;
/**
 * Whoever may write a change may also correct it, and whoever may review changes
 * may also settle a dispute about one.
 */
export const canDo = ({ tasks }: { tasks: string[] }, task: RunTask) =>
	tasks.includes(requiredFor[task]);

/**
 * The folders with everything one agent should read for a task: first the
 * agents it extends and itself, then its skills. A shipped agent gets only the
 * skills that fit the task. What a project gave its own agents always fits.
 */
export function guidanceFor(
	factoryRoot: string,
	projectRoot: string,
	config: ProjectConfig,
	{ agent, task }: { agent: string; task: RunTask },
) {
	const { factory, localDefinitions, resolved } = loadProjectTeam(
		factoryRoot,
		projectRoot,
		config,
	);
	const member = resolved.agents.find(({ id }) => id === agent);
	if (!member) throw Error(`Unknown agent: ${agent}`);
	if (!canDo(member, task)) throw Error(`${agent} does not ${task}`);

	const localAgents = new Map(localDefinitions.map((a) => [a.id, a]));
	const localSkills = new Set(resolved.localSkills.map(({ name }) => name));
	const own = member.lineage.flatMap((id) => localAgents.get(id) ?? []);
	const bundles = [
		...taskBundles[task],
		...own.flatMap((a) => a.bundles ?? []),
	];
	const fitting = new Set([
		...factory.bundleSkills(bundles),
		...own.flatMap((a) => a.skills ?? []),
	]);
	const skills = resolve(
		member.skills.filter((name) => fitting.has(name)),
		new Set(member.skills),
	);
	const place = (isLocal: boolean, local: string, shipped: string) =>
		isLocal
			? { origin: "project" as const, directory: join(projectRoot, local) }
			: { origin: "factory" as const, directory: join(factoryRoot, shipped) };
	return {
		revision: resolved.revision,
		agents: member.lineage.map((name) => ({
			name,
			version: (localAgents.get(name) ?? factory.definitions.get(name))
				?.version,
			...place(
				localAgents.has(name),
				`.factory/agents/${name}`,
				`agents/${name}`,
			),
		})),
		skills: skills.map((name) => ({
			name,
			...place(
				localSkills.has(name),
				`.factory/skills/${name}`,
				`.agents/skills/${name}`,
			),
		})),
	};
}

/** The text of an AGENT.md or SKILL.md without its metadata. */
export const withoutFrontmatter = (text: string) =>
	text.replace(frontmatter, "").trim();
