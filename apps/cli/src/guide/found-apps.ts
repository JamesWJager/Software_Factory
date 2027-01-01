import {
	activeApps,
	filesOfOwner,
} from "../../../../adapters/github/src/owner.js";
import { parseAppIds } from "../../../../packages/config/src/index.js";
import { printable } from "../../../../packages/contracts/src/index.js";
import { configPath } from "../../../../packages/installation/src/index.js";
import type { AppRole } from "./apps.js";
import type { Project } from "./project.js";

export type FoundApp = {
	id: number;
	/** Its name on GitHub, where GitHub shows it. */
	slug: string | undefined;
	/** The owner's projects that use it, the latest change first. */
	repositories: string[];
};

/** As many as one digit can pick. */
const mostOffered = 9;
/** No configuration is this long, and reading a huge one would take minutes. */
const longestConfig = 65_536;
const secondsToSearch = 20;
const secondsToName = 5;

/** Gives up on something that only makes a step easier. */
async function within<T>(seconds: number, work: Promise<T>): Promise<T> {
	let timer: NodeJS.Timeout | undefined;
	const limit = new Promise<never>((_, reject) => {
		timer = setTimeout(
			() => reject(Error("GitHub took too long")),
			seconds * 1000,
		);
	});
	return Promise.race([work, limit]).finally(() => clearTimeout(timer));
}

/** Asks a few projects of each App for its name, and each project only once. */
async function namesOf(
	{ connect }: Project,
	apps: [number, string[]][],
): Promise<Map<number, string>> {
	const asked = new Set(apps.flatMap(([, projects]) => projects.slice(0, 3)));
	const active = await Promise.all(
		[...asked].map((repository) =>
			within(secondsToName, activeApps(connect(repository))).catch(
				() => new Map<number, string>(),
			),
		),
	);
	return new Map(active.flatMap((names) => [...names]));
}

/**
 * Finds the Apps that do this part in other projects of the same owner, without
 * those in `except`. GitHub has no list of somebody's Apps for the sign-in of
 * the GitHub CLI, but the factory's configuration in each project names the two
 * it uses, and for what.
 */
export async function findApps(
	project: Project,
	role: AppRole,
	except: (number | undefined)[],
) {
	const { files, isComplete } = await within(
		secondsToSearch,
		filesOfOwner(project.client, configPath),
	);
	const otherRole = role === "engineering" ? "review" : "engineering";
	const users = new Map<number, string[]>();
	const withOtherPart = new Set<number | undefined>(except);
	for (const { repository, text } of files) {
		if (repository === project.repository || text.length > longestConfig)
			continue;
		const { [role]: id, [otherRole]: other } = parseAppIds(text);
		withOtherPart.add(other);
		if (id) users.set(id, [...(users.get(id) ?? []), repository]);
	}
	// An App with the other part in any project would only cause a mix-up.
	const fitting = [...users].filter(([id]) => !withOtherPart.has(id));
	const offered = fitting.slice(0, mostOffered);
	const names = await namesOf(project, offered);
	return {
		apps: offered.map(
			([id, repositories]): FoundApp => ({
				id,
				slug: names.get(id),
				repositories,
			}),
		),
		/** How many more there are than the list has room for. */
		more: fitting.length - offered.length,
		isComplete,
	};
}

/** One line about an App, for somebody who chooses between several. */
export function describeApp({ id, slug, repositories }: FoundApp) {
	const projects = repositories.map((repository) => repository.split("/")[1]);
	const more = projects.length - 2;
	const usedBy =
		more > 0
			? `${projects.slice(0, 2).join(", ")} and ${more} more`
			: projects.join(" and ");
	return printable(`${slug ? `${slug}, ` : ""}App ${id}, used by ${usedBy}`);
}
