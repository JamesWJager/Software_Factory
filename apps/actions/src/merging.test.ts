import { expect, it, vi } from "vitest";
import { reviewed, works } from "../../../tests/support/factory-world.js";
import {
	afterPlan,
	another,
	asked,
	audited,
	changing,
	commitToMain,
	merging,
	migration,
	one,
	protect,
	said,
	slot,
	turnOn,
	two,
	type World,
} from "../../../tests/support/merge-world.js";

// Each test starts many Git processes, which take longer on a busy machine.
vi.setConfig({ testTimeout: 60_000 });

it("merges the next pull request, checks the result, and only then goes on", async () => {
	const world = await two();
	const { github, first, second } = world;
	const head = world.head();
	const onto = github.branch("main");
	turnOn(world, true);
	await world.tell("schedule");
	expect(asked(world)).toMatchObject([
		{ pullRequest: first.number, sha: head, merge_method: "merge" },
	]);
	expect(first.merged).toBe(true);
	expect(github.commits.get(github.branch("main") ?? "")?.parents).toEqual([
		onto,
		head,
	]);
	// The ticket stays open until the merged commit was checked.
	expect(world.labels(7)).toEqual(["verifying"]);
	expect(github.issues.get(7)?.state).toBe("open");
	expect(said(world, second.number)[0]).toContain(
		`pull request ${first.number} was merged, and the checks`,
	);

	await world.settle();
	expect(github.issues.get(7)?.state).toBe("closed");
	expect(asked(world)).toHaveLength(2);
	expect(second.merged).toBe(true);
	await world.settle();
	expect(github.issues.get(3)?.state).toBe("closed");
	expect(asked(world)).toHaveLength(2);
});

it("records why a change qualified, who merged it and how, and the commits", async () => {
	const world = await one(merging, migration);
	const { github, pull } = world;
	github.review(pull.number, "APPROVED", world.head());
	const onto = github.branch("main");
	turnOn(world, true);
	await world.tell("schedule");
	const mergeCommit = github.branch("main");
	const [planned, ended] = audited(world, 7);
	expect(planned).toMatchObject({
		type: "merge-planned",
		pullRequest: pull.number,
		revision: world.head(),
		target: "main",
		targetRevision: onto,
		method: "merge",
		initiator: "owner",
		approvedBy: "owner",
		reviews: [
			{ agent: "reviewer" },
			{ agent: "security" },
			{ agent: "database" },
		],
	});
	expect(ended).toMatchObject({
		type: "merge-ended",
		outcome: "merged",
		mergeCommit,
		by: "factory-engineering[bot]",
		checks: ["ci"],
	});
	expect(github.commits.get(mergeCommit ?? "")?.message).toBe(
		`Merge pull request #${pull.number} for ticket 7\n\nRefs #7`,
	);
});

it("merges a protected change only with an approval of exactly its commit", async () => {
	const world = await one(merging, migration);
	const { github, pull } = world;
	turnOn(world, true);
	await world.tell("schedule");
	expect(asked(world)).toEqual([]);
	github.review(pull.number, "APPROVED", "a".repeat(40));
	await world.tell("schedule");
	expect(asked(world)).toEqual([]);
	github.review(pull.number, "APPROVED", world.head());
	await world.tell("schedule");
	expect(asked(world)).toMatchObject([{ sha: world.head() }]);
});

it.each([
	["level 3", { ...merging, autonomyLevel: 3 }],
	["level 4 without a word about merges", { autonomyLevel: 4 }],
	[
		"another branch than the default one",
		{ autonomyLevel: 4, pullRequests: { mergeInto: "release" } },
	],
])("merges nothing with %s", async (_, settings) => {
	const world = await one(settings);
	turnOn(world, true);
	await world.tell("schedule");
	expect(world.labels()).toEqual(["ready-to-merge"]);
	expect(asked(world)).toEqual([]);
	expect(world.github.recorded("line.json")?.merging).toBeUndefined();
});

it("says what it may do, and what is wrong with the branch that the project names", async () => {
	const world = await one({
		autonomyLevel: 4,
		pullRequests: { mergeInto: "release" },
	});
	turnOn(world, true);
	await world.tell("schedule");
	const [text] = said(world, world.pull.number);
	expect(text).toMatch(
		/\*\*Target:\*\* the project lets the factory merge into `release`, and its default branch is `main`/,
	);
	expect(text).toContain("It merges nothing until the project lets it");
});

it.each([
	["no rule", ({ github }: World) => void github.rulesets.splice(0)],
	[
		"a rule that the factory's App may bypass",
		({ github }: World) =>
			void Object.assign(github.rulesets[0] ?? {}, {
				current_user_can_bypass: "always",
			}),
	],
	[
		"a rule of which GitHub does not say so",
		({ github }: World) =>
			github.refuse("GET", "/rulesets/1", () => ({
				status: 404,
				headers: {},
				body: { message: "Not Found" },
			})),
	],
	[
		"a rule that wants something else than the settings",
		(world: World) => protect(world, { strict: true }),
	],
	[
		"a rule that wants less than the settings",
		(world: World) => protect(world, { strict: false }),
		{ ...merging.pullRequests, requireUpToDate: true },
	],
])("merges nothing with %s, and names the rule", async (_, change, pullRequests = merging.pullRequests) => {
	const world = await one({ ...merging, pullRequests });
	change(world);
	turnOn(world, true);
	await world.tell("schedule");
	expect(asked(world)).toEqual([]);
	expect(said(world, world.pull.number)[0]).toContain("**Branch rule:**");
});

it.each([
	[
		"a push",
		(world: World) => void world.push(),
		"something about the pull request",
	],
	[
		"an objection",
		(world: World) =>
			world.github.review(world.pull.number, "CHANGES_REQUESTED", world.head()),
		"something about the pull request",
	],
	[
		"a check that fails now",
		({ github }: World) => {
			github.checksOf = () => [{ name: "ci", conclusion: "failure" }];
		},
		"something about the pull request",
	],
	[
		"a switch for merges that is off",
		(world: World) => turnOn(world, false),
		"MERGE_ENABLED",
	],
	[
		"a switch for reviews that is off",
		({ github }: World) => github.variables.put("REVIEW_ENABLED", "false"),
		"REVIEW_ENABLED",
	],
	[
		"a rule that is turned off",
		({ github }: World) =>
			void Object.assign(github.rulesets[0] ?? {}, { enforcement: "disabled" }),
		"Branch rule",
	],
	[
		"a changed setting",
		(world: World) => commitToMain(world, { ".factory/config.yml": "{}" }),
		"main moved on",
	],
])("does not merge after %s that comes once the merge is planned", async (_, happens, why) => {
	const world = await one();
	const head = world.head();
	turnOn(world, true);
	afterPlan(world, () => happens(world));
	await world.tell("schedule");
	expect(asked(world)).toEqual([]);
	expect(audited(world, 7)).toMatchObject([
		{ type: "merge-planned", revision: head },
		{
			type: "merge-ended",
			outcome: "withdrawn",
			detail: expect.stringContaining(why),
		},
	]);
	expect(slot(world)).toBeUndefined();
});
it("decides again when somebody puts a commit on the default branch after the plan", async () => {
	const world = await one();
	const { github } = world;
	turnOn(world, true);
	let onto: string | undefined;
	afterPlan(world, () => {
		onto = commitToMain(world, { "other.md": "x" });
	});
	await world.tell("schedule");
	expect(audited(world, 7)).toMatchObject([
		{ type: "merge-planned" },
		{ outcome: "withdrawn", detail: "main moved on meanwhile" },
		{ type: "merge-planned", targetRevision: onto },
		{ outcome: "merged", mergeCommit: github.branch("main") },
	]);
});

it("does not ask when the whole factory is turned off after the plan", async () => {
	const world = await one();
	const { github } = world;
	turnOn(world, true);
	afterPlan(world, () => github.variables.put("FACTORY_ENABLED", "false"));
	await world.tell("schedule");
	expect(asked(world)).toEqual([]);
	// Nothing was asked, so nothing has to be waited for later.
	expect(slot(world)).toBeUndefined();
	github.variables.put("FACTORY_ENABLED", "true");
	await world.tell("schedule");
	expect(asked(world)).toHaveLength(1);
});

it("checks a merge that happened, also while merges are turned off", async () => {
	const world = await two();
	turnOn(world, true);
	await world.tell("schedule");
	turnOn(world, false);
	await world.settle();
	expect(world.github.issues.get(7)?.state).toBe("closed");
	expect(asked(world)).toHaveLength(1);
});

it("asks for one merge when two events arrive at once", async () => {
	const world = await two();
	const { github, first } = world;
	turnOn(world, true);
	// The second job runs while the first one is about to ask.
	github.beforeNext("PUT", `/pulls/${first.number}/merge`, async () => {
		await world.tell("schedule");
	});
	await world.tell("schedule");
	expect(asked(world)).toMatchObject([{ pullRequest: first.number }]);
	// And both may find out at the same moment whose turn it is.
	const other = await two();
	turnOn(other, true);
	await Promise.all([other.tell("schedule"), other.tell("schedule")]);
	expect(asked(other)).toMatchObject([{ pullRequest: other.first.number }]);
});

it("merges one that had to be brought up to date only after it was checked again", async () => {
	const settings = {
		autonomyLevel: 4,
		pullRequests: { mergeInto: "main", requireUpToDate: true },
	};
	const world = await one(settings, works, [
		changing("src/3.ts"),
		...Array(6).fill(reviewed()),
	]);
	const { github, pull } = world;
	const second = await another(world, 3);
	const before = second.head.sha;
	turnOn(world, true);
	await world.tell("schedule");
	await world.settle();
	await world.tell("schedule");
	await world.settle();
	expect(pull.merged).toBe(true);
	expect(second.merged).toBe(true);
	const merged = asked(world).at(-1);
	expect(merged?.sha).not.toBe(before);
	expect(github.isAncestor(before ?? "", merged?.sha ?? "")).toBe(true);
	// Two reviews of the update, after two for each pull request.
	expect(world.given.filter((run) => run.includes(" review "))).toHaveLength(6);
});

it("waits for the checks of a merge by a person", async () => {
	const world = await two();
	const { github, first } = world;
	const merged = world.merge();
	github.checksOf = (sha) =>
		sha === merged
			? [{ name: "ci", status: "in_progress", conclusion: null }]
			: [{ name: "ci" }];
	turnOn(world, true);
	await world.tell("schedule");
	await world.settle();
	expect(first.merged).toBe(true);
	expect(asked(world)).toEqual([]);
	github.checksOf = () => [{ name: "ci" }];
	await world.tell("schedule");
	await world.tell("schedule");
	expect(asked(world)).toMatchObject([{ pullRequest: world.second.number }]);
});

it("waits for the checks of a commit that came without a ticket", async () => {
	const world = await one();
	const { github, pull } = world;
	const other = commitToMain(world, { "other.md": "x" });
	let result: object = { status: "in_progress", conclusion: null };
	github.checksOf = (sha) => [{ name: "ci", ...(sha === other ? result : {}) }];
	turnOn(world, true);
	await world.tell("schedule");
	expect(said(world, pull.number)[0]).toMatch(
		new RegExp(`\\*\\*Default branch:\\*\\* .*${other} have not ended`),
	);
	result = { conclusion: "failure" };
	await world.tell("schedule");
	expect(said(world, pull.number)[0]).toMatch(
		new RegExp(`\\*\\*Default branch:\\*\\* .*failed.*${other}: ci`),
	);
	expect(asked(world)).toEqual([]);
	result = {};
	await world.tell("schedule");
	expect(asked(world)).toHaveLength(1);
});

it.each([
	[
		"goes into another branch",
		(world: World) => void Object.assign(world.pull, { base: { ref: "next" } }),
	],
	[
		"was opened by somebody else",
		(world: World) =>
			void Object.assign(world.pull, {
				user: { login: "stranger", type: "User" },
			}),
	],
])("leaves a pull request alone that %s, and goes on with the others", async (_, change) => {
	const world = await two();
	change(world);
	turnOn(world, true);
	await world.tell("schedule");
	expect(asked(world)).toMatchObject([{ pullRequest: world.second.number }]);
	expect(said(world, world.first.number)[0]).toContain(
		"the factory could not merge this commit",
	);
});

it("says what GitHub refused, lets the others go ahead, and does not keep asking", async () => {
	const world = await two();
	const { github, first, second } = world;
	const text = "At least 1 approving review is required";
	github.refuse("PUT", `/pulls/${first.number}/merge`, () => ({
		status: 405,
		headers: {},
		body: { message: text },
	}));
	turnOn(world, true);
	await world.tell("schedule");
	expect(asked(world).map(({ pullRequest }) => pullRequest)).toEqual([
		first.number,
		second.number,
	]);
	expect(first.merged).toBe(false);
	expect(said(world, first.number)[0]).toContain(`GitHub said "${text}"`);
	// The default branch moved on, so once more for the first. Then no more.
	await world.settle();
	await world.tell("schedule");
	await world.tell("schedule");
	expect(asked(world)).toHaveLength(3);
	expect(world.labels(7)).toEqual(["ready-to-merge"]);
	// An hour later it may be worth asking again.
	const line = github.recorded("line.json");
	const [place] = line.places;
	const at = new Date(Date.now() - 3_700_000).toISOString();
	github.record("line.json", {
		...line,
		places: [{ ...place, refused: { ...place.refused, at } }],
	});
	await world.tell("schedule");
	expect(asked(world)).toHaveLength(4);
});
