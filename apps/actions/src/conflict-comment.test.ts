import { expect, it, vi } from "vitest";
import {
	published,
	reviewed,
	reviewing,
} from "../../../tests/support/factory-world.js";
import type { GitHubRequest } from "../../../tests/support/fake-github.js";
import {
	another,
	changing,
	commitToMain,
	merging,
	one,
	turnOn,
	type World,
} from "../../../tests/support/merge-world.js";

// Each test starts many Git processes, which take longer on a busy machine.
vi.setConfig({ testTimeout: 60_000 });

const theirs = { "src/a.ts": "export const a = 9;\n" };
const reviews = [reviewed(), reviewed()];
/** What the factory said about conflicts on a pull request. */
const warnings = ({ github }: World, number: number) =>
	(github.comments.get(number) ?? [])
		.map(({ body }) => body)
		.filter((body) => body.startsWith("<!-- factory:conflict-"));

/** A finished pull request, and somebody else's change of the same line. */
async function conflicting(settings: object = reviewing, rest = reviews) {
	const world = await published([...reviews, ...rest], settings);
	await world.settle();
	commitToMain(world, theirs);
	return world;
}

it.each([
	["level 3", reviewing],
	["level 4 where people merge", { autonomyLevel: 4 }],
	[
		"level 3 with a branch named for merges",
		{ ...reviewing, pullRequests: { mergeInto: "main" } },
	],
])("says once on a finished pull request that it conflicts, at %s", async (_, settings) => {
	const world = await conflicting(settings);
	const { github, pull } = world;
	const head = world.head();
	const runs = world.given.length;
	await world.tell("schedule");
	expect(warnings(world, pull.number)).toEqual([
		expect.stringContaining(
			`\`main\` and commit ${head} of this pull request changed the same lines, so GitHub cannot merge them`,
		),
	]);
	expect(warnings(world, pull.number)[0]).toContain(
		"merge `main` into the branch of this pull request and resolve the conflicts",
	);

	await world.tell("schedule");
	await world.tell("pull_request_target", {
		pull_request: { number: pull.number, head: { ref: pull.head.ref } },
	});
	await world.settle();
	expect(warnings(world, pull.number)).toHaveLength(1);
	expect(world.labels()).toEqual(["ready-to-merge"]);
	expect(world.head()).toBe(head);
	expect(world.given).toHaveLength(runs);
	expect(github.dispatches).toEqual([]);
});

it("says it again for a new commit that conflicts, once that one is finished", async () => {
	const world = await conflicting(reviewing, [...reviews]);
	const { pull } = world;
	await world.tell("schedule");
	const head = world.push();
	await world.tell("pull_request_target", {
		pull_request: { number: pull.number, head: { ref: pull.head.ref } },
	});
	// Its checks and reviews are still to come.
	expect(warnings(world, pull.number)).toHaveLength(1);
	await world.settle();
	await world.tell("schedule");
	expect(world.labels()).toEqual(["ready-to-merge"]);
	expect(warnings(world, pull.number)).toEqual([
		expect.any(String),
		expect.stringContaining(head),
	]);
});

it("says nothing while GitHub has not worked out whether there is a conflict", async () => {
	const world = await conflicting();
	world.github.mergeableAfter = 1000;
	await world.tell("schedule");
	expect(warnings(world, world.pull.number)).toEqual([]);
	world.github.mergeableAfter = 0;
	await world.tell("schedule");
	expect(warnings(world, world.pull.number)).toHaveLength(1);
});

it("says nothing about one that is behind without a conflict", async () => {
	const world = await published(reviews);
	await world.settle();
	commitToMain(world, { "other.md": "x" });
	await world.tell("schedule");
	expect(warnings(world, world.pull.number)).toEqual([]);
});

it("tries again later, and goes on with the others, when GitHub fails on one", async () => {
	const world = await published([...reviews, changing("src/3.ts"), ...reviews]);
	await world.settle();
	const second = await another(world, 3);
	commitToMain(world, { ...theirs, "src/3.ts": "export const a = 9;\n" });
	const { failures } = world.github;
	let isBroken = true;
	const probe = ({ method, path }: GitHubRequest) => {
		if (isBroken) failures.push(probe);
		return isBroken &&
			method === "POST" &&
			path.endsWith(`/issues/${world.pull.number}/comments`)
			? { status: 500, body: { message: "Server Error" } }
			: undefined;
	};
	failures.push(probe);
	const notes = await world.tell("schedule");
	expect(notes.join("\n")).toContain(
		"Nobody could say on the pull request of #7 whether it conflicts",
	);
	expect(warnings(world, world.pull.number)).toEqual([]);
	expect(warnings(world, second.number)).toHaveLength(1);
	isBroken = false;
	await world.tell("schedule");
	expect(warnings(world, world.pull.number)).toHaveLength(1);
});

it("says it also while merges are paused", async () => {
	const world = await published([...reviews, changing("src/3.ts"), ...reviews]);
	await world.settle();
	const waiting = await another(world, 3);
	const mergeCommit = world.merge();
	world.github.checksOf = (sha) =>
		sha === mergeCommit ? [{ name: "ci", conclusion: "failure" }] : [];
	await world.tell("pull_request_target", {
		pull_request: { head: { ref: world.pull.head.ref } },
	});
	await world.settle();
	expect(
		[...world.github.issues.values()].map(({ title }) => title),
	).toContainEqual(expect.stringContaining("paused merges"));
	// The conflict comes only now, while merges are paused.
	commitToMain(world, { "src/3.ts": "export const a = 9;\n" });
	await world.tell("schedule");
	expect(warnings(world, waiting.number)).toHaveLength(1);
});

it("leaves it to the order of updates where pull requests have to be up to date", async () => {
	const world = await conflicting({
		...reviewing,
		pullRequests: { requireUpToDate: true, maxUpdates: 2 },
	});
	await world.tell("schedule");
	expect(warnings(world, world.pull.number)).toEqual([]);
});

it("leaves it to an agent where the factory merges by itself", async () => {
	const world = await one(merging);
	commitToMain(world, theirs);
	turnOn(world, true);
	await world.tell("schedule");
	expect(warnings(world, world.pull.number)).toEqual([]);
});
