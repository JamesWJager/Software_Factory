import { z } from "zod";
import type { GitHubClient } from "./client.js";

/**
 * GitHub reduces every role to one of these, including those an organization
 * defines: `maintain` counts as `write` and `triage` as `read`.
 */
const permissionSchema = z.object({
	permission: z.enum(["admin", "write", "read", "none"]),
});

/** Whether somebody may change the project, and so decide for it. */
export const writeAccess =
	(client: GitHubClient) =>
	async (login: string): Promise<boolean> => {
		const { permission } = await client.get(
			`/collaborators/${encodeURIComponent(login)}/permission`,
			permissionSchema,
		);
		return permission === "admin" || permission === "write";
	};
