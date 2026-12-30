import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { stringify } from "yaml";
import { z } from "zod";
import {
	type ProjectConfig,
	parseProjectConfig,
} from "../../config/src/index.js";
import { discoverRepository } from "../../discovery/src/index.js";
import { resolveProjectTeam } from "../../registry/src/index.js";
import { lineDiff } from "./diff.js";

export const configPath = ".factory/config.yml";
export const lockPath = ".factory/factory.lock";
export const manifestPath = ".factory/installation.json";
const agentsPath = "AGENTS.md";

const sha256 = z.string().regex(/^[a-f0-9]{64}$/);
const digests = z.record(z.string(), sha256);
/**
 * The revisions a project selected. The factory's own repository keeps a
 * different file at this path, which pins only the skills it bundles.
 */
export const projectLockSchema = z.strictObject({
	version: z.literal(1),
	factory: z.string().regex(/^[a-f0-9]{40}$/),
	team: z.strictObject({ id: z.string(), digest: sha256, bundles: sha256 }),
	agents: z.record(
		z.string(),
		z.strictObject({ version: z.string(), digest: sha256 }),
	),
	skills: z.strictObject({
		source: z.literal("mattpocock/skills"),
		revision: z.string(),
	}),
	local: z.strictObject({ agents: digests, skills: digests }),
});

export const manifestSchema = z.strictObject({
	version: z.literal(1),
	files: z.array(
		z.strictObject({
			path: z.string().min(1),
			digest: sha256,
		}),
	),
});

/** Who may change a resource after installation: its owner, or the factory. */
type Owner = "project" | "factory";

/** Never includes existing content the factory did not write: it may be secret. */
export type FileChange = { path: string; owner: Owner } & (
	| { action: "unchanged" }
	| { action: "create" | "update"; content: string; diff: string }
	| { action: "conflict"; content: string; reason: string }
);
export type ResourceChange = {
	kind: "label" | "secret";
	name: string;
	owner: Owner;
	description: string;
	/** "unverified": the project's current GitHub settings were not supplied. */
	action: "create" | "unchanged" | "manual" | "unverified";
};
/** The project's current GitHub settings, as read by an adapter. */
export type CurrentResources = {
	labels: { name: string; description?: string }[];
};

export const digest = (content: string) =>
	createHash("sha256").update(content).digest("hex");

/** Reads a regular file, refusing links so a plan never leaves the project. */
export function readProjectFile(
	root: string,
	path: string,
): string | undefined {
	const parts = path.split("/");
	for (const [index] of parts.entries()) {
		const current = parts.slice(0, index + 1).join("/");
		const found = lstatSync(join(root, current), { throwIfNoEntry: false });
		if (!found) return undefined;
		if (index < parts.length - 1 && !found.isDirectory())
			throw Error(`${current} is not a regular directory`);
		if (index === parts.length - 1 && !found.isFile())
			throw Error(`${current} is not a regular file`);
	}
	return readFileSync(join(root, path), "utf8");
}

/**
 * new: nothing to preserve yet, so engineering conventions are proposed too.
 * existing: a project without a factory.
 * adoption: factory files are present, but no record of installing them.
 * installed: the factory recorded an earlier installation.
 */
export const modes = ["new", "existing", "adoption", "installed"] as const;
export type Mode = (typeof modes)[number];

export function detectMode(root: string): Mode {
	if (readProjectFile(root, manifestPath) !== undefined) return "installed";
	if ([configPath, lockPath].some((path) => readProjectFile(root, path)))
		return "adoption";
	const boilerplate =
		/^(\.git|\.gitignore|\.gitattributes|(readme|license)(\..+)?)$/i;
	return readdirSync(root).every((name) => boilerplate.test(name))
		? "new"
		: "existing";
}

/** Whether a lockfile came from a factory, whichever revision wrote it. */
function isFactoryLock(content: string) {
	try {
		return projectLockSchema.safeParse(JSON.parse(content)).success;
	} catch {
		return false;
	}
}

/** The owner wrote or edited the configuration, so setup must not change it. */
export function hasOwnConfig(root: string) {
	const current = readProjectFile(root, configPath);
	return (
		current !== undefined &&
		installedDigests(root).get(configPath) !== digest(current)
	);
}

/** What the factory last wrote to each file it created or adopted. */
export function installedDigests(root: string) {
	const source = readProjectFile(root, manifestPath);
	if (source === undefined) return new Map<string, string>();
	let input: unknown;
	try {
		input = JSON.parse(source);
	} catch {
		throw Error("Invalid installation manifest");
	}
	const result = manifestSchema.safeParse(input);
	if (!result.success) throw Error("Invalid installation manifest");
	return new Map(result.data.files.map((file) => [file.path, file.digest]));
}

function compareFile(
	path: string,
	content: string,
	current: string | undefined,
	installed: string | undefined,
): FileChange {
	const untouched = installed === (current && digest(current));
	const owner =
		path !== configPath &&
		path !== agentsPath &&
		(current === undefined || installed !== undefined)
			? "factory"
			: "project";
	const change = { path, owner } as const;
	if (current === content) return { ...change, action: "unchanged" };
	if (untouched)
		return {
			...change,
			action: current === undefined ? "create" : "update",
			content,
			diff: lineDiff(current ?? "", content),
		};
	const reason =
		path === configPath && current !== undefined
			? "You wrote or edited this file. Edit it to change your choices"
			: installed === undefined
				? "Exists and was not created by the factory"
				: current === undefined
					? "Deleted since the factory wrote it"
					: "Edited since the factory wrote it";
	return { ...change, action: "conflict", content, reason };
}

/** An owner's own formatting and comments stay when the choices are the same. */
function planConfig(
	choices: ProjectConfig,
	current: string | undefined,
	installed: string | undefined,
): FileChange {
	const content = stringify(choices);
	if (current !== undefined) {
		try {
			if (stringify(parseProjectConfig(current)) === content)
				return { path: configPath, owner: "project", action: "unchanged" };
		} catch {
			// An invalid configuration differs from any valid choices.
		}
	}
	return compareFile(configPath, content, current, installed);
}

function lockfile(
	factoryRevision: string,
	team: ReturnType<typeof resolveProjectTeam>,
) {
	const local = (entries: { name: string; digest: string }[]) =>
		Object.fromEntries(entries.map((entry) => [entry.name, entry.digest]));
	const lock = projectLockSchema.parse({
		version: 1,
		factory: factoryRevision,
		team: {
			id: team.team,
			digest: team.teamDigest,
			bundles: team.bundlesDigest,
		},
		agents: Object.fromEntries(
			team.pinnedAgents.map(({ id, ...pin }) => [id, pin]),
		),
		skills: { source: "mattpocock/skills", revision: team.revision },
		local: {
			agents: local(team.localAgents),
			skills: local(team.localSkills),
		},
	});
	return `${JSON.stringify(lock, null, 2)}\n`;
}

/** Ticket states from docs/ticket-lifecycle.md, tracked as labels. */
const labels: [string, string][] = [
	["needs-triage", "Assess scope and eligibility"],
	["needs-info", "Await clarification"],
	["ready-for-agent", "Eligible for scheduling"],
	["blocked", "Await a prerequisite"],
	["in-progress", "A lead owns implementation or active rework"],
	["in-review", "Check the proposed change and review it"],
	["needs-rework", "Return findings to the lead"],
	["needs-approval", "Await required human approval"],
	["ready-to-merge", "All applicable gates passed for the current revision"],
	["verifying", "Verify the merged change on the development branch"],
	["completed", "Development verification passed"],
	["ready-for-human", "A human must take over or resolve an escalation"],
];

function planResources(
	config: ProjectConfig,
	current: CurrentResources | undefined,
): ResourceChange[] {
	// GitHub treats label names that differ only in case as the same label.
	const existing = current?.labels.map((label) => label.name.toLowerCase());
	const secrets: [string | undefined, string][] = [
		[config.credentials.appPrivateKeySecret, "GitHub App private key"],
		[config.credentials.providerSecret, "Execution provider credential"],
	];
	return [
		...labels.map(([name, description]): ResourceChange => {
			const change = { kind: "label" as const, name, description };
			if (!existing)
				return { ...change, owner: "factory", action: "unverified" };
			return existing.includes(name)
				? { ...change, owner: "project", action: "unchanged" }
				: { ...change, owner: "factory", action: "create" };
		}),
		...secrets.flatMap(([name, description]): ResourceChange[] =>
			name
				? [
						{
							kind: "secret",
							name,
							description,
							owner: "project",
							action: "manual",
						},
					]
				: [],
		),
	];
}

/**
 * Proposes the changes an installation would make, without making any. The same
 * project, choices and factory revision always give the same plan and digest, so
 * an approval can name exactly what was previewed.
 */
export function planInstallation(input: {
	factoryRoot: string;
	/** The commit `factoryRoot` was checked out from. */
	factoryRevision: string;
	projectRoot: string;
	choices: ProjectConfig;
	/** Omit when GitHub was not consulted. */
	resources?: CurrentResources;
}) {
	const { factoryRoot, factoryRevision, projectRoot, choices } = input;
	const installed = installedDigests(projectRoot);
	const currentConfig = readProjectFile(projectRoot, configPath);
	const currentLock = readProjectFile(projectRoot, lockPath);
	const team = resolveProjectTeam(factoryRoot, projectRoot, choices);
	const mode = detectMode(projectRoot);
	if (mode === "adoption" && currentLock && isFactoryLock(currentLock))
		installed.set(lockPath, digest(currentLock));
	const files = [
		planConfig(choices, currentConfig, installed.get(configPath)),
		compareFile(
			lockPath,
			lockfile(factoryRevision, team),
			currentLock,
			installed.get(lockPath),
		),
		...(mode === "new"
			? [
					compareFile(
						agentsPath,
						readFileSync(join(factoryRoot, "templates/AGENTS.md"), "utf8"),
						undefined,
						undefined,
					),
				]
			: []),
	];
	const { technologies, testCommands, ciWorkflows, unknowns } =
		discoverRepository(projectRoot);
	const plan = {
		version: 1 as const,
		mode,
		project: { technologies, testCommands, ciWorkflows, unknowns },
		team: {
			id: team.team,
			agents: team.agents.map((agent) => agent.id),
			required: team.required,
			disabled: choices.disabledAgents ?? [],
		},
		files,
		resources: planResources(choices, input.resources),
		conflicts: files
			.filter((file) => file.action === "conflict")
			.map((file) => file.path),
	};
	// Covers what is there now, so an approval lapses when that changes.
	const current = [currentConfig, currentLock].map((text) =>
		text === undefined ? null : digest(text),
	);
	return { ...plan, digest: digest(JSON.stringify([plan, current])) };
}
export type InstallationPlan = ReturnType<typeof planInstallation>;

/** Shows names from the project as text, never as terminal instructions. */
const printable = (text: string) =>
	text.replace(
		/[\p{Cc}\p{Cf}\u2028\u2029]/gu,
		(character) =>
			`\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`,
	);

const listed = (names: string[]) => names.map(printable).join(", ") || "none";

/** What setup found and the team it proposes, before any choice is made. */
export function renderProject({ mode, project, team }: InstallationPlan) {
	return [
		`Mode: ${mode}`,
		`Detected: ${listed(project.technologies.map((t) => t.name))}`,
		`Test commands: ${listed(project.testCommands.map((t) => t.command))}`,
		`Team ${team.id}: ${listed(team.agents)}`,
		`Always included: ${listed(team.required)}`,
		`Left out: ${listed(team.disabled)}`,
	].join("\n");
}

/** A preview for people. Automation should read the plan itself. */
export function renderPlan(plan: InstallationPlan): string {
	const row = (action: string, text: string) => `${action.padEnd(10)}${text}`;
	const indent = (text: string) => text.split("\n").map((line) => `  ${line}`);
	const lines = [renderProject(plan), "", "Files"];
	for (const file of plan.files) {
		const name = `${file.path} (${file.owner})`;
		if (file.action === "conflict")
			lines.push(
				row(file.action, `${name}: ${file.reason}`),
				"  The factory would write:",
				...indent(lineDiff("", file.content)),
			);
		else lines.push(row(file.action, name));
		if ("diff" in file) lines.push(...indent(file.diff));
	}
	lines.push("", "GitHub resources");
	for (const { action, kind, name, owner, description } of plan.resources)
		lines.push(row(action, ` ${kind} ${name} (${owner}): ${description}`));
	const { ciWorkflows } = plan.project;
	if (ciWorkflows.length)
		lines.push(
			"",
			"Existing CI stays as it is:",
			...ciWorkflows.map((name) => `  ${printable(name)}`),
		);
	const count = plan.conflicts.length;
	if (count)
		lines.push(
			"",
			`${count} conflict${count === 1 ? "" : "s"} to resolve before applying`,
		);
	lines.push("", `Plan ${plan.digest}`);
	return lines.join("\n");
}
