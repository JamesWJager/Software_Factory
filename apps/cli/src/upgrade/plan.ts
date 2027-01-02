import { existsSync } from "node:fs";
import { join } from "node:path";
import { loadProjectConfig } from "../../../../packages/config/src/index.js";
import {
	readCompatibility,
	workflowPath,
} from "../../../../packages/distribution/src/index.js";
import {
	applyInstallation,
	configPath,
	digest,
	lockPath,
	manifestPath,
	planInstallation,
	projectLockSchema,
	readProjectFile,
} from "../../../../packages/installation/src/index.js";
import type { Git } from "../guide/project.js";
import { compareNeeds } from "./needs.js";
import { stepsFor } from "./steps.js";
import {
	dateOf,
	installedRevision,
	readInstalled,
	requireEarlier,
	requireKnownFiles,
	requireKnownFormats,
} from "./versions.js";

export type UpgradeInput = {
	/** The folder of the new version, and its commit. */
	factory: { root: string; revision: string; git: Git };
	projectRoot: string;
	/** The project's name on GitHub, when its folder says so. */
	repository?: string | undefined;
};

/** What a lockfile pins, by a name for people. */
function pinsOf(source: string) {
	const { team, agents, skills, local } = projectLockSchema.parse(
		JSON.parse(source),
	);
	const unnamed = (kind: string, entries: Record<string, string>) =>
		Object.entries(entries).map(
			([name, content]) => [`${kind} ${name}`, { content }] as const,
		);
	return new Map<string, { version?: string; content: string }>([
		[`Team ${team.id}`, { content: team.digest }],
		["Skill bundles", { content: team.bundles }],
		...Object.entries(agents).map(
			([name, { version, digest: content }]) =>
				[`Agent ${name}`, { version, content }] as const,
		),
		[
			"Skills",
			{ version: skills.revision.slice(0, 7), content: skills.revision },
		],
		...unnamed("Your own agent", local.agents),
		...unnamed("Your own skill", local.skills),
	]);
}
/** What is pinned differently. The factory's own commit is named elsewhere. */
function comparePins(before: string, after: string) {
	const [from, to] = [pinsOf(before), pinsOf(after)];
	return [...new Set([...from.keys(), ...to.keys()])].flatMap((name) => {
		const [old, next] = [from.get(name), to.get(name)];
		if (old?.content === next?.content && old?.version === next?.version)
			return [];
		const change = !old
			? "new"
			: !next
				? "no longer used"
				: old.version === next.version
					? "changed"
					: `${old.version} to ${next.version}`;
		return [{ name, change }];
	});
}

/**
 * Compares the version a project runs with this one. Nothing when they are the
 * same. It fails where going on would be wrong, and says why. Every way to
 * another version asks here first.
 */
export async function findMove({ factory, projectRoot }: UpgradeInput) {
	const { root, revision, git } = factory;
	const compatibility = readCompatibility(root);
	requireKnownFiles(projectRoot, compatibility);
	const installed = installedRevision(projectRoot);
	// Without one, an interrupted setup has only begun.
	if (installed === undefined || installed === revision) return undefined;
	const before = await readInstalled(git, installed);
	await requireEarlier(git, installed, revision);
	requireKnownFormats(before.formats, compatibility);
	return before;
}

/**
 * Proposes the move of a project to this version, and writes nothing. The files
 * are planned the way setup plans them, from the choices that are there.
 */
export async function planUpgrade(upgradeInput: UpgradeInput) {
	const { factory, projectRoot, repository } = upgradeInput;
	const { root, revision, git } = factory;
	if (!existsSync(join(projectRoot, manifestPath)))
		throw Error(
			`There is no factory in ${projectRoot} to upgrade. To set it up, run pnpm guide with the path of the project.`,
		);
	const before = await findMove(upgradeInput);
	const isComplete =
		installedRevision(projectRoot) !== undefined &&
		existsSync(join(projectRoot, configPath));
	if (!isComplete)
		throw Error(
			`The factory's files in ${projectRoot} are not complete, so nothing shows which version the project uses and what you chose. Get them back with Git, then try again.`,
		);
	const config = loadProjectConfig(join(projectRoot, configPath));
	const { runtime } = readCompatibility(root);
	const to = { runtime, revision, date: (await dateOf(git, revision)) ?? "" };
	const input = {
		factoryRoot: root,
		factoryRevision: revision,
		projectRoot,
		choices: config,
	};
	const installation = planInstallation(input);
	const { files, conflicts } = installation;
	const lock = files.find(({ path }) => path === lockPath);
	const currentLock = readProjectFile(projectRoot, lockPath);
	const needs = before && (await compareNeeds(before.read, config));
	const changed = files.flatMap(({ path, action }) =>
		action === "unchanged" ? [] : [path],
	);
	const upgrade = {
		version: 1 as const,
		from: before?.version ?? to,
		to,
		files,
		conflicts,
		pins:
			lock && lock.action === "update" && currentLock !== undefined
				? comparePins(currentLock, lock.content)
				: [],
		settings: needs?.settings ?? [],
		switches: needs?.switches ?? [],
		permissions: needs?.permissions ?? [],
		steps:
			needs && changed.length && !conflicts.length
				? stepsFor({
						config,
						needs,
						workflow: readProjectFile(projectRoot, workflowPath) ?? "",
						changed: [...changed, manifestPath],
						repository,
					})
				: [],
	};
	return {
		...upgrade,
		// Covers all of the preview, and what is in the project's files now.
		digest: digest(JSON.stringify([upgrade, installation.digest])),
		installation: { input, plan: installation },
	};
}
export type UpgradePlan = Awaited<ReturnType<typeof planUpgrade>>;

/** Writes the files of an upgrade that the owner approved, and nothing else. */
export async function applyUpgrade(input: UpgradeInput, approval: string) {
	const upgrade = await planUpgrade(input);
	if (approval !== upgrade.digest)
		throw Error(
			"Approval does not match the current plan. The project or the factory changed since the preview, so nothing was written. Look at the new preview first",
		);
	const { input: files, plan } = upgrade.installation;
	applyInstallation(files, plan.digest);
	return upgrade;
}
