import {
	activeApps,
	filesOfOwner,
} from "../../../../adapters/github/src/owner.js";
import { parseIdentities } from "../../../../packages/config/src/index.js";
import { printable } from "../../../../packages/contracts/src/index.js";
import { configPath } from "../../../../packages/installation/src/index.js";
import type { AppRole } from "./apps.js";
import type { Project } from "./project.js";

export type FoundApp = {
	id: number;
	/** Its name on GitHub, where GitHub shows it. */
	slug: string | undefined;
	/** The owner's projects that use it, the latest change first. */
	repositories: [string, ...string[]];
};

/** As many as one digit can pick. */
const most = 9;

/**
 * Finds the Apps that do this part in other projects of the same owner. GitHub
 * has no list of somebody's Apps for the sign-in of the GitHub CLI, but the
 * factory's configuration in each project names the two it uses, and for what.
 */
export async function findApps(
	{ client, connect }: Project,
	role: AppRole,
): Promise<FoundApp[]> {
	const found = new Map<number, FoundApp["repositories"]>();
	const elsewhere = new Set<number>();
	for (const { repository, text } of await filesOfOwner(client, configPath))
		for (const [as, identity] of Object.entries(parseIdentities(text))) {
			if (!identity) continue;
			if (as !== role) elsewhere.add(identity.appId);
			else {
				const known = found.get(identity.appId);
				if (known) known.push(repository);
				else found.set(identity.appId, [repository]);
			}
		}
	// An App with the other part in any project would only cause a mix-up.
	const fitting = [...found].filter(([id]) => !elsewhere.has(id));
	return Promise.all(
		fitting.slice(0, most).map(async ([id, repositories]) => ({
			id,
			slug: (await activeApps(connect(repositories[0]))).get(id),
			repositories,
		})),
	);
}

/** One line about an App, for somebody who chooses between several. */
export function describeApp({ id, slug, repositories }: FoundApp) {
	const names = repositories.map((repository) => repository.split("/")[1]);
	const more = names.length - 2;
	const users =
		more > 0
			? `${names.slice(0, 2).join(", ")} and ${more} more`
			: names.join(" and ");
	return printable(`${slug ? `${slug}, ` : ""}App ${id}, used by ${users}`);
}
