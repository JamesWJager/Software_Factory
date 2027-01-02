import {
	type IdentityName,
	lackingIn,
	namedPermissions,
} from "../../../../adapters/github/src/auth.js";
import type { ProjectConfig } from "../../../../packages/config/src/index.js";
import { compareNeeds } from "../upgrade/needs.js";
import type { findMove } from "../upgrade/versions.js";
import type { Project } from "./project.js";
import { causeOf, lastRun } from "./runs.js";
import type { Walk } from "./walk.js";

/** What an App may lack, in GitHub's words, and how the guide knows. */
export type Need = { permissions: string; why: string };
export type Needs = Partial<Record<IdentityName, Need>>;

/**
 * Gives an App a permission. It takes two places, and whoever does only the first
 * one sees the permission there, while the App still does not have it.
 */
export const permissionSteps = (appId: number, permissions: string) => [
	`On the App's own page: press "Edit" beside App ${appId}, then "Permissions & events" on the left. Under "Repository permissions", set ${permissions}. Save at the bottom. If it is set already, go on.`,
	'Where the App is installed: press "Install App" on the left, then the gear. GitHub asks you to review the new permission. Accept it. Without this second place, the App does not have it.',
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
): Promise<Needs> {
	const needs: Needs = {};
	if (move) {
		const { permissions } = await compareNeeds(move.read, config);
		for (const { identity, permissions: missing } of permissions)
			needs[identity] = {
				permissions: namedPermissions(missing),
				why: "The version of the factory that you are about to install needs it, and the one in your project did not.",
			};
	}
	const last = await lastRun(project);
	if (last?.conclusion !== "failure") return needs;
	const lacking = lackingIn((await causeOf(walk, project, last.id)) ?? "");
	if (lacking)
		needs[lacking.identity] = {
			permissions: lacking.permissions,
			why: "The factory's last run on GitHub stopped because it was missing.",
		};
	return needs;
}
