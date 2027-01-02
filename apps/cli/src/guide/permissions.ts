import {
	type IdentityName,
	type Level,
	refusalIn,
} from "../../../../adapters/github/src/auth.js";
import type { ProjectConfig } from "../../../../packages/config/src/index.js";
import { compareNeeds } from "../upgrade/needs.js";
import type { findMove } from "../upgrade/versions.js";
import type { Project } from "./project.js";
import { causeOf, lastRun } from "./runs.js";
import type { Walk } from "./walk.js";

/** What an App may lack, and how the guide knows. */
export type AppNeed = { permissions: Record<string, Level>; why: string };
export type AppNeeds = Partial<Record<IdentityName, AppNeed>>;

/**
 * Gives an App a permission. It takes two places, and whoever does only the first
 * one sees the permission there, while the App still does not have it.
 */
export const permissionSteps = (appId: number, permissions: string) => [
	`On the App's own page: press "Edit" beside App ${appId}, then "Permissions & events" on the left. Under "Repository permissions", set ${permissions}. Save at the bottom. If it is set already, go on.`,
	'Where the App is installed: press "Install App" on the left, then the gear. GitHub asks you to review the new permission. Accept it. Without this second place, the App does not have it.',
];

/** Lets an App work on a project, from the page that lists the owner's Apps. */
export const installSteps = (
	appId: number,
	repository: string,
	state: "not installed" | "suspended",
) =>
	state === "suspended"
		? [
				`Press "Edit" beside App ${appId}, then "Install App" on the left, then the gear.`,
				"Scroll down, and end the suspension.",
			]
		: [
				`Press "Edit" beside App ${appId}, then "Install App" on the left. If another project uses it already, press the gear there.`,
				`Choose "Only select repositories", pick ${repository} and save.`,
			];

/**
 * Which Apps may lack a permission, before anything in the project changes.
 * GitHub shows what an App may do only to the App itself, and the guide can't
 * read a saved key. So it goes by what the last run said, and by what this
 * version needs and the installed one did not.
 */
export async function findNeeds(
	walk: Walk,
	project: Project,
	move: Awaited<ReturnType<typeof findMove>>,
	config: ProjectConfig,
): Promise<AppNeeds> {
	const needs: AppNeeds = {};
	const add = (
		identity: IdentityName,
		permissions: Record<string, Level>,
		reason: string,
	) => {
		const before = needs[identity];
		needs[identity] = {
			permissions: { ...before?.permissions, ...permissions },
			why: [before?.why, reason].filter(Boolean).join(" "),
		};
	};
	if (move)
		for (const { identity, permissions } of (
			await compareNeeds(move.read, config)
		).permissions)
			add(
				identity,
				permissions,
				"The version of the factory that you are about to install needs more than the one in your project did.",
			);
	const last = await lastRun(project);
	if (last?.conclusion !== "failure") return needs;
	const refusal = refusalIn((await causeOf(walk, project, last.id)) ?? "");
	if (refusal?.state === "lacks permissions")
		add(
			refusal.identity,
			refusal.permissions,
			"The factory's last run on GitHub stopped because a permission was missing.",
		);
	return needs;
}
