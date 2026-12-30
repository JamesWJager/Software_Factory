import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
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

const manifestSchema = z.strictObject({
	version: z.literal(1),
	files: z.array(
		z.strictObject({
			path: z.string().min(1),
			digest: z.string().regex(/^[a-f0-9]{64}$/),
		}),
	),
});

/** Who may change a resource after installation: its owner, or the factory. */
type Owner = "project" | "factory";

export type FileChange = {
	path: string;
	owner: Owner;
	action: "create" | "update" | "unchanged" | "conflict";
	/** What the file should contain, or already does when unchanged. */
	content: string;
	diff?: string;
	reason?: string;
};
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
function readProjectFile(root: string, path: string): string | undefined {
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

function installedDigests(root: string) {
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
	owner: Owner,
	content: string,
	current: string | undefined,
	installed: string | undefined,
): FileChange {
	const change = { path, owner, content };
	if (current === content) return { ...change, action: "unchanged" };
	if (current === undefined && installed === undefined)
		return { ...change, action: "create", diff: lineDiff("", content) };
	if (current !== undefined && installed === digest(current))
		return { ...change, action: "update", diff: lineDiff(current, content) };
	const reason =
		installed === undefined
			? "Exists and was not created by the factory"
			: current === undefined
				? "Deleted since the factory wrote it"
				: "Edited since the factory wrote it";
	return { ...change, action: "conflict", reason };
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
				return compareFile(configPath, "project", current, current, installed);
		} catch {
			// An invalid configuration differs from any valid choices.
		}
	}
	return compareFile(configPath, "project", content, current, installed);
}

/** The exact factory, team, agent and skill revisions the project selected. */
function lockfile(
	factoryRoot: string,
	projectRoot: string,
	config: ProjectConfig,
) {
	const team = resolveProjectTeam(factoryRoot, projectRoot, config);
	const local = (entries: { name: string; digest: string }[]) =>
		Object.fromEntries(entries.map((entry) => [entry.name, entry.digest]));
	const shipped = (path: string) =>
		digest(readFileSync(join(factoryRoot, path), "utf8"));
	const lock = {
		version: 1,
		team: {
			id: team.team,
			digest: shipped(`teams/${team.team}/team.yml`),
			bundles: shipped("skills/bundles.yml"),
		},
		agents: Object.fromEntries(
			team.agents
				.filter((agent) => agent.source === "factory")
				.map((agent) => [
					agent.id,
					{
						version: agent.version,
						digest: shipped(`agents/${agent.id}/AGENT.md`),
					},
				]),
		),
		skills: { source: "mattpocock/skills", revision: team.revision },
		local: {
			agents: local(team.localAgents),
			skills: local(team.localSkills),
		},
	};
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
	projectRoot: string;
	/** Defaults to the project's existing configuration, then to the defaults. */
	choices?: ProjectConfig;
	/** Omit when GitHub was not consulted. */
	resources?: CurrentResources;
}) {
	const { factoryRoot, projectRoot } = input;
	const installed = installedDigests(projectRoot);
	const currentConfig = readProjectFile(projectRoot, configPath);
	const config = input.choices ?? parseProjectConfig(currentConfig ?? "{}");
	const files = [
		planConfig(config, currentConfig, installed.get(configPath)),
		compareFile(
			lockPath,
			"factory",
			lockfile(factoryRoot, projectRoot, config),
			readProjectFile(projectRoot, lockPath),
			installed.get(lockPath),
		),
	];
	const { technologies, testCommands, ciWorkflows, unknowns } =
		discoverRepository(projectRoot);
	const plan = {
		version: 1 as const,
		project: { technologies, testCommands, ciWorkflows, unknowns },
		files,
		resources: planResources(config, input.resources),
		conflicts: files
			.filter((file) => file.action === "conflict")
			.map((file) => file.path),
	};
	return { ...plan, digest: digest(JSON.stringify(plan)) };
}
export type InstallationPlan = ReturnType<typeof planInstallation>;

/** A preview for people. Automation should read the plan itself. */
export function renderPlan(plan: InstallationPlan): string {
	const row = (action: string, text: string) => `${action.padEnd(10)}${text}`;
	const lines = ["Files"];
	for (const { action, path, owner, reason, diff } of plan.files) {
		lines.push(row(action, `${path}${reason ? `: ${reason}` : ` (${owner})`}`));
		if (diff) lines.push(...diff.split("\n").map((line) => `  ${line}`));
	}
	lines.push("", "GitHub resources");
	for (const { action, kind, name, description } of plan.resources)
		lines.push(row(action, ` ${kind} ${name}: ${description}`));
	const { ciWorkflows } = plan.project;
	if (ciWorkflows.length)
		lines.push("", `Existing CI stays as it is: ${ciWorkflows.join(", ")}`);
	const count = plan.conflicts.length;
	if (count)
		lines.push(
			"",
			`${count} conflict${count === 1 ? "" : "s"} to resolve before applying`,
		);
	lines.push("", `Plan ${plan.digest}`);
	return lines.join("\n");
}
