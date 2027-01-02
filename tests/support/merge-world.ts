import { readFileSync, writeFileSync } from "node:fs";
import { published, reviewed, ticket, works } from "./factory-world.js";

/** Projects at the autonomy level that covers merges, for tests of them. */
export type World = Awaited<ReturnType<typeof published>>;
const mergeCheck = "Factory / merge-eligibility";

/** Turns on the rule that setup proposes. */
export function protect(
	{ github }: World,
	{ appId = 22, strict = false }: { appId?: number; strict?: boolean } = {},
) {
	github.rulesets.splice(0);
	github.rulesets.push({
		id: 1,
		name: "Software Factory",
		target: "branch",
		enforcement: "active",
		conditions: {},
		rules: [
			{ type: "pull_request" },
			{
				type: "required_status_checks",
				parameters: {
					strict_required_status_checks_policy: strict,
					required_status_checks: [
						{ context: mergeCheck, integration_id: appId },
					],
				},
			},
		],
	});
}
/** What the factory says about the turn of a pull request. */
export const said = ({ github }: World, pullRequest: number) =>
	(github.comments.get(pullRequest) ?? [])
		.map(({ body }) => body)
		.filter((body) => body.startsWith("<!-- factory:merge-order -->"));

/** Another ticket, with a pull request of its own that is ready to merge. */
export async function another(world: World, number: number, body = "") {
	const before = new Set(world.github.pulls.keys());
	world.github.addIssue(number, {
		...ticket,
		body: `${ticket.body} (${number})${body}`,
	});
	await world.run(world.authorize(number));
	await world.settle();
	const pull = [...world.github.pulls.values()].find(
		(found) => !before.has(found.number),
	);
	if (!pull) throw Error("Nothing was published");
	return pull;
}

export const merging = {
	autonomyLevel: 4,
	pullRequests: { mergeInto: "main" },
};
/** Each change has a file of its own, so that no two conflict. */
export const changing = (path: string) => ({
	...works,
	edit: { [path]: `export const a = "${path}";\n` },
});
export const turnOn = ({ github }: World, isOn: boolean) =>
	github.variables.put("MERGE_ENABLED", String(isOn));
/** Every time the factory asked GitHub to merge, in order. */
export const asked = ({ github }: World) =>
	github.writes
		.filter(({ path }) => path.endsWith("/merge"))
		.map(({ path, body }) => ({
			pullRequest: Number(path.split("/").at(-2)),
			...(body as { sha: string; merge_method: string }),
		}));

/** One pull request that is ready, while automatic merges are turned off. */
export async function one(
	settings: object = merging,
	work: typeof works = works,
	/** What agents deliver after the first pull request is ready. */
	rest = [3, 5, 8].flatMap((n) => [
		changing(`src/${n}.ts`),
		...[reviewed(), reviewed()],
	]),
) {
	const world = await published(
		[reviewed(), reviewed(), ...rest],
		settings,
		work,
	);
	turnOn(world, false);
	const { pullRequests = {} } = settings as {
		pullRequests?: { requireUpToDate?: boolean };
	};
	protect(world, { strict: pullRequests.requireUpToDate ?? false });
	await world.settle();
	return world;
}
/** Two of them. The one of ticket 7 was ready first. */
export async function two(settings?: object) {
	const world = await one(settings);
	const second = await another(world, 3);
	return { ...world, first: world.pull, second };
}

export const migration = {
	...works,
	edit: { ...works.edit, "db/migrations/1.sql": "drop table a;\n" },
};

/** What the factory wrote down about merges of a ticket. */
export const audited = ({ github }: World, ticket: number) =>
	(
		github.recorded(`audit/${ticket}.json`).entries as {
			type: string;
			outcome?: string;
		}[]
	).filter(({ type }) => type.startsWith("merge-"));
export const slot = ({ github }: World) => github.recorded("line.json").merging;

/** Somebody puts files on the default branch, without the factory. */
export function commitToMain({ github }: World, more: Record<string, string>) {
	const main = github.branch("main") ?? "";
	const files = new Map(github.trees.get(github.commits.get(main)?.tree ?? ""));
	for (const [path, content] of Object.entries(more))
		files.set(path, { mode: "100644", sha: github.addBlob(content) });
	const { sha } = github.addCommit(github.addTree(files), [main], "By hand");
	github.refs.set("refs/heads/main", sha);
	return sha;
}
/** Lets something happen as soon as the records say that a merge is planned. */
export function afterPlan({ github }: World, action: () => void) {
	const probe = () => {
		if (slot({ github } as World)) action();
		else github.failures.push(probe);
		return undefined;
	};
	github.failures.push(probe);
}

/** The owner changes the level on the default branch. */
export function setLevel({ checkout }: World, level: number) {
	const path = `${checkout}/.factory/config.yml`;
	const config = readFileSync(path, "utf8");
	writeFileSync(
		path,
		config.replace(/autonomyLevel: \d/, `autonomyLevel: ${level}`),
	);
}
