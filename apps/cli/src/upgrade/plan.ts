import { existsSync } from "node:fs";
import { join } from "node:path";
import { loadProjectConfig } from "../../../../packages/config/src/index.js";
import {
	pinnedRevision,
	readCompatibility,
	workflowPath,
} from "../../../../packages/distribution/src/index.js";
import {
	applyInstallation,
	configPath,
	digest,
	isInterrupted,
	lockPath,
	manifestPath,
	planInstallation,
	projectLockSchema,
	readProjectFile,
} from "../../../../packages/installation/src/index.js";
import { coversMerging } from "../../../../packages/policy/src/index.js";
import { compareNeeds } from "./needs.js";
import { stepsFor } from "./steps.js";
import {
	dateOf,
	findMove,
	installedRevision,
	readEarlier,
	type Source,
} from "./versions.js";

export type UpgradeInput = {
	/** The folder of the new version, and its commit. */
	factory: Source;
	projectRoot: string;
	/** The project's name on GitHub, when its folder says so. */
	repository?: string | undefined;
	/** The workflow on the default branch, as the folder last saw it on GitHub. */
	published?: string | undefined;
};

/** With this setting, an owner lets the factory merge. */
const mergeSetting = "pullRequests.mergeInto";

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
 * Proposes the move of a project to this version, and writes nothing. The files
 * are planned the way setup plans them, from the choices that are there.
 */
export async function planUpgrade(upgradeInput: UpgradeInput) {
	const { factory, projectRoot, repository, published } = upgradeInput;
	const { root, revision, git } = factory;
	if (!existsSync(join(projectRoot, manifestPath)))
		throw Error(
			`There is no factory in ${projectRoot} to upgrade. To set it up, run pnpm guide with the path of the project.`,
		);
	const before = await findMove(factory, projectRoot);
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
	const workflow = readProjectFile(projectRoot, workflowPath) ?? "";

	// The files can be here already while GitHub still has the earlier ones.
	const atWork = pinnedRevision(published ?? "");
	const isWaiting =
		!before && atWork !== undefined && atWork !== revision && !conflicts.length;
	const open = isWaiting ? await readEarlier(factory, atWork) : undefined;
	const steps = conflicts.length
		? []
		: needs
			? stepsFor({ config, needs, workflow, revision, repository })
			: open && published !== undefined
				? stepsFor({
						config,
						needs: await compareNeeds(open.read, config),
						workflow: published,
						revision,
						repository,
					})
				: [];
	const upgrade = {
		version: 1 as const,
		from: before?.version ?? to,
		to,
		files,
		conflicts,
		/** An earlier run stopped halfway, so there is something left to write. */
		isInterrupted: isInterrupted(projectRoot),
		// Nothing when an interrupted run already replaced the earlier lockfile.
		pins:
			lock?.action === "update" && currentLock !== undefined
				? comparePins(currentLock, lock.content)
				: before
					? undefined
					: [],
		settings: needs?.settings ?? [],
		switches: needs?.switches ?? [],
		/** Level 4 was chosen for a version in which it could not merge yet. */
		mergingBecomesPossible:
			coversMerging(config) &&
			(needs?.settings ?? []).some(({ name }) => name === mergeSetting),
		permissions: needs?.permissions ?? [],
		steps,
	};
	return {
		...upgrade,
		/** Whether an approval would write anything. */
		isNeeded:
			upgrade.isInterrupted ||
			files.some(({ action }) => action !== "unchanged"),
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
