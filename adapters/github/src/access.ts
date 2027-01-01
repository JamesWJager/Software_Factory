import { z } from "zod";
import type { GitHubClient } from "./client.js";

/**
 * GitHub reduces every role to one of these, including those an organization
 * defines: `maintain` counts as `write` and `triage` as `read`.
 */
const permissionSchema = z.object({
	permission: z.enum(["admin", "write", "read", "none"]),
});

const accessOf =
	(...sufficient: z.infer<typeof permissionSchema>["permission"][]) =>
	(client: GitHubClient) =>
	async (login: string): Promise<boolean> => {
		const { permission } = await client.get(
			`/collaborators/${encodeURIComponent(login)}/permission`,
			permissionSchema,
		);
		return sufficient.includes(permission);
	};

/** Whether somebody may change the project, and so decide for it. */
export const writeAccess = accessOf("admin", "write");
/** Whether somebody may change the project's settings, its rules included. */
export const adminAccess = accessOf("admin");
