import { afterEach, expect, it, vi } from "vitest";
import {
	finding,
	reviewed,
	usage,
	works,
} from "../../../tests/support/factory-world.js";
import {
	another,
	asked,
	audited,
	changing,
	commitToMain,
	merging,
	migration,
	one,
	said,
	turnOn,
	type World,
} from "../../../tests/support/merge-world.js";

// Each test starts many Git processes, which take longer on a busy machine.
vi.setConfig({ testTimeout: 60_000 });

const worlds: World[] = [];
/** Whatever happens in a test, the history of a branch only ever grows. */
afterEach(() => {
	for (const { github } of worlds.splice(0))
		for (const { path, body } of github.writes) {
			expect(JSON.stringify(body ?? "")).not.toContain('"force":true');
			if (path.includes("/git/refs/heads/")) throw Error(`Moved ${path}`);
		}
});

const start = async (...about: Parameters<typeof one>) => {
	const world = await one(...about);
	worlds.push(world);
	return world;
};

/** What an agent makes of a conflict about `src/a.ts`. */
const resolved = (content: string) => ({
	edit: { "src/a.ts": content },
	output: {
		status: "completed",
		title: "Keep both values of a",
		description: "The default branch wanted 9, and the ticket 2.",
		disputes: [],
	},
	usage,
});
const theirs = { "src/a.ts": "export const a = 9;\n" };
const reviews = [reviewed(), reviewed()];

/**
 * Two finished pull requests. The one that is next changed the same line as
 * somebody else did on the default branch since.
 */
async function conflicting(
	rest: object[] = [resolved("export const a = 11;\n"), ...reviews],
	settings: object = merging,
) {
	const world = await start(settings, works, [
		changing("src/3.ts"),
		...reviews,
		...rest,
	] as never);
	const second = await another(world, 3);
	const old = world.head();
	const main = commitToMain(world, theirs);
	turnOn(world, true);
	return { ...world, first: world.pull, second, old, main };
}
const comments = ({ github }: World, number: number) =>
	(github.comments.get(number) ?? []).map(({ body }) => body).join("\n");

it("gives a conflict to the agent that wrote the change, and merges the others meanwhile", async () => {
	const world = await conflicting();
	const { github, first, second, old, main } = world;
	await world.tell("schedule");
	expect(world.labels(7)).toEqual(["needs-rework"]);
	expect(world.head()).toBe(old);
	expect(second.merged).toBe(true);
	expect(world.checks("merge-eligibility").at(-1)).toMatchObject({
		head_sha: old,
		output: { summary: expect.stringContaining("conflicts with the default") },
	});
	expect(comments(world, first.number)).toContain(
		`The agent who wrote the change resolves the conflict with commit ${main}`,
	);
	expect(said(world, first.number)[0]).toMatch(
		/\*\*Conflict:\*\* .*same lines[\s\S]*The others go ahead/,
	);

	await world.settle();
	await world.tell("schedule");
	await world.settle();
	expect(first.merged).toBe(true);
	const last = asked(world).at(-1);
	expect(github.commits.get(last?.sha ?? "")?.parents).toEqual([old, main]);
	expect(github.issues.get(7)?.state).toBe("closed");
	// The resolution got two reviews of its own.
	expect(world.given.filter((run) => run.includes(" review "))).toHaveLength(6);
	expect(world.given.filter((run) => run.includes(" rework "))).toEqual([
		expect.stringContaining(old),
	]);
});

it("says that it merges one that is behind, and checks the result", async () => {
	const world = await start(merging, works, []);
	const { github, pull } = world;
	const main = commitToMain(world, { "other.md": "x" });
	await world.tell("schedule");
	expect(said(world, pull.number)[0]).toContain(
		"It lacks the latest commits of `main`",
	);
	expect(asked(world)).toEqual([]);

	turnOn(world, true);
	await world.tell("schedule");
	expect(pull.merged).toBe(true);
	expect(said(world, pull.number)[0]).toMatch(
		/was merged[\s\S]*lacked the latest commits of `main`/,
	);
	expect(audited(world, 7)).toMatchObject([
		{ type: "merge-planned", targetRevision: main, isBehind: true },
		{ outcome: "merged" },
	]);
	// Nobody had checked both together, so the ticket waits for that.
	expect(world.labels()).toEqual(["verifying"]);
	expect(said(world, pull.number)).toHaveLength(1);
	await world.settle();
	expect(world.records(7).verifications).toMatchObject([
		{ mergeCommit: pull.merge_commit_sha, passed: true },
	]);
	expect(github.issues.get(7)?.state).toBe("closed");
});

it("says nothing like that about one that is up to date", async () => {
	const world = await start(merging, works, []);
	const { pull } = world;
	await world.tell("schedule");
	expect(said(world, pull.number)[0]).not.toContain("lacks");
	turnOn(world, true);
	await world.tell("schedule");
	expect(said(world, pull.number)[0]).toContain("was merged");
	expect(said(world, pull.number)[0]).not.toContain("lacked");
	expect(audited(world, 7)[0]).not.toHaveProperty("isBehind");
});

it("asks a person once an agent settled as many conflicts as the project allows", async () => {
	const world = await conflicting(undefined, {
		...merging,
		pullRequests: { mergeInto: "main", maxUpdates: 1 },
	});
	const { first } = world;
	await world.tell("schedule");
	turnOn(world, false);
	await world.settle();
	expect(world.labels(7)).toEqual(["ready-to-merge"]);
	const runs = world.given.length;
	commitToMain(world, { "src/a.ts": "export const a = 10;\n" });
	turnOn(world, true);
	for (const _ of [1, 2]) {
		await world.tell("schedule");
		await world.settle();
	}
	expect(first.merged).toBe(false);
	expect(world.given).toHaveLength(runs);
	expect(world.labels(7)).toEqual(["ready-to-merge"]);
	expect(said(world, first.number)[0]).toContain(
		"could not merge this commit: it and `main` changed the same lines",
	);
	expect(
		comments(world, first.number).split("had a conflict in it settled, once"),
	).toHaveLength(2);
});

it("lets a person settle what an agent leaves unresolved, within the attempts of the ticket", async () => {
	const unresolved = { ...resolved(""), edit: { "notes.md": "Unclear." } };
	const world = await conflicting([unresolved, unresolved, unresolved], {
		...merging,
		budgets: { maxAttempts: 2 },
	});
	const { first, second, old } = world;
	await world.tell("schedule");
	await world.settle();
	expect(world.labels(7)).toEqual(["ready-for-human"]);
	expect(world.head()).toBe(old);
	expect(first.merged).toBe(false);
	expect(second.merged).toBe(true);
	expect(world.given.filter((run) => run.includes(" rework "))).toHaveLength(2);
});

it("starts no agent for a conflict while the owner has turned that off", async () => {
	const world = await conflicting();
	const { github, second } = world;
	const runs = world.given.length;
	github.variables.put("IMPLEMENTATION_ENABLED", "false");
	await world.tell("schedule");
	await world.settle();
	await world.tell("schedule");
	expect(world.labels(7)).toEqual(["needs-rework"]);
	expect(second.merged).toBe(true);
	expect(world.given).toHaveLength(runs);
	expect(github.said(7).join("\n")).toContain("IMPLEMENTATION_ENABLED");
});

it.each([
	["needs a moment", 2, "needs-rework"],
	["never says", 1000, "ready-to-merge"],
])("starts an agent only when GitHub shows a conflict, which %s", async (_, count, state) => {
	const world = await conflicting();
	const { github, first, second } = world;
	github.mergeableAfter = 1000;
	github.beforeNext("PUT", `/pulls/${first.number}/merge`, async () => {
		github.mergeableAfter = count;
	});
	await world.tell("schedule");
	expect(world.labels(7)).toEqual([state]);
	expect(second.merged).toBe(true);
});

it.each([
	["level 3", { autonomyLevel: 3 }],
	["level 4 where people merge", { autonomyLevel: 4 }],
])("leaves a conflict to people at %s", async (_, settings) => {
	const world = await conflicting([], settings);
	await world.tell("schedule");
	await world.settle();
	expect(world.labels(7)).toEqual(["ready-to-merge"]);
	expect(world.given.some((run) => run.includes(" rework "))).toBe(false);
	expect(asked(world)).toEqual([]);
});

it("wants a new approval of a protected change after an agent settled its conflict", async () => {
	const world = await start(merging, migration, [
		// A third one looks at the database.
		reviewed(),
		resolved("export const a = 11;\n"),
		...Array(3).fill(reviewed()),
	]);
	const { github, pull } = world;
	github.review(pull.number, "APPROVED", world.head());
	commitToMain(world, theirs);
	turnOn(world, true);
	await world.tell("schedule");
	await world.settle();
	expect(world.labels()).toEqual(["needs-approval"]);
	await world.tell("schedule");
	expect(pull.merged).toBe(false);
	github.review(pull.number, "APPROVED", world.head());
	await world.tell("schedule");
	expect(pull.merged).toBe(true);
});

it("takes what a person pushed instead of an agent's answer", async () => {
	const world = await conflicting();
	await world.tell("schedule");
	const work = world.nextWork();
	await work.decide();
	const pushed = world.push();
	await work.agent();
	await work.publish().catch(() => {});
	expect(world.head()).toBe(pushed);
});

const strict = {
	autonomyLevel: 4,
	pullRequests: { mergeInto: "main", requireUpToDate: true },
};

it("brings the one up to date that is next in the order of merges, and asks for no other", async () => {
	const world = await start(strict, works, [
		changing("src/3.ts"),
		...Array(6).fill(reviewed()),
	]);
	const { github, pull } = world;
	// Its ticket has the lower number, but it was ready later.
	const second = await another(world, 3);
	const [old, other] = [world.head(), second.head.sha];
	const main = commitToMain(world, { "other.md": "x" });
	turnOn(world, true);
	await world.tell("schedule");
	expect(github.commits.get(world.head())?.parents).toEqual([old, main]);
	expect(world.labels(7)).toEqual(["in-review"]);
	expect(world.labels(3)).toEqual(["ready-to-merge"]);
	expect(said(world, second.number)[0]).toContain(
		"**Up to date:** it lacks the latest commits of `main`",
	);
	// GitHub would refuse what is behind, so nobody asks.
	expect(asked(world)).toEqual([]);

	await world.settle();
	await world.tell("schedule");
	await world.settle();
	expect(asked(world).map(({ pullRequest }) => pullRequest)).toEqual([
		pull.number,
		second.number,
	]);
	expect(asked(world).map(({ sha }) => sha)).not.toContain(other);
	expect(said(world, pull.number)[0]).not.toContain("lacked");
});

it("goes on with the others while an agent settles a conflict of one that has to be up to date", async () => {
	const world = await conflicting(
		[
			...reviews,
			resolved("export const a = 11;\n"),
			...Array(4).fill(reviewed()),
		],
		strict,
	);
	const { github, first, second } = world;
	await world.tell("schedule");
	expect(world.labels(7)).toEqual(["needs-rework"]);
	// Its agent has not started yet when the other one gets its turn.
	const [waiting] = github.dispatches.splice(0);
	await world.tell("schedule");
	expect(world.labels(3)).toEqual(["in-review"]);
	await world.settle();
	expect(second.merged).toBe(true);
	expect(world.labels(7)).toEqual(["needs-rework"]);

	if (waiting) github.dispatches.push(waiting);
	await world.settle();
	for (const _ of [1, 2]) {
		await world.tell("schedule");
		await world.settle();
	}
	expect(first.merged).toBe(true);
});

it("brings others up to date when GitHub does not take one that already is", async () => {
	const world = await start(strict, works, [
		changing("src/3.ts"),
		...Array(6).fill(reviewed()),
	]);
	const { github, pull } = world;
	const second = await another(world, 3);
	github.refuse("PUT", `/pulls/${pull.number}/merge`, () => ({
		status: 405,
		headers: {},
		body: { message: "At least 1 approving review is required" },
	}));
	commitToMain(world, { "other.md": "x" });
	turnOn(world, true);
	for (const _ of [1, 2, 3]) {
		await world.tell("schedule");
		await world.settle();
	}
	expect(pull.merged).toBe(false);
	expect(second.merged).toBe(true);
});

it("merges one of which GitHub does not say whether it is behind", async () => {
	const world = await start(merging, works, []);
	const { github, pull } = world;
	const main = commitToMain(world, { "other.md": "x" });
	github.refuse("GET", `/compare/${main}...${world.head()}`, () => ({
		status: 500,
		headers: {},
		body: { message: "Server Error" },
	}));
	turnOn(world, true);
	const notes = await world.tell("schedule");
	expect(pull.merged).toBe(true);
	expect(notes.join("\n")).toContain("Nobody knows whether #7 is behind");
});

it("brings the others up to date while nobody may correct the one that was updated", async () => {
	const world = await start(strict, works, [
		changing("src/3.ts"),
		...reviews,
		...[reviewed(finding), reviewed()],
		...reviews,
	]);
	const { github } = world;
	const second = await another(world, 3);
	commitToMain(world, { "other.md": "x" });
	turnOn(world, true);
	github.variables.put("IMPLEMENTATION_ENABLED", "false");
	for (const _ of [1, 2, 3]) {
		await world.tell("schedule");
		await world.settle();
	}
	expect(world.labels(7)).toEqual(["needs-rework"]);
	expect(second.merged).toBe(true);
});

it.each([
	["a person", false, "ready-for-human"],
	["nobody, if somebody pushes at that moment", true, "in-review"],
])("gives a conflict beside a workflow file to %s", async (_, isPushed, state) => {
	const world = await start(merging, works, Array(4).fill(reviewed()));
	const { github, pull } = world;
	const files = new Map(
		github.trees.get(github.commits.get(world.head())?.tree ?? ""),
	);
	files.set(".github/workflows/x.yml", {
		mode: "100644",
		sha: github.addBlob("on: push"),
	});
	const { sha } = github.addCommit(
		github.addTree(files),
		[world.head()],
		"By hand",
	);
	github.refs.set("refs/heads/factory/ticket-7", sha);
	await world.tell("schedule");
	await world.settle();
	github.review(pull.number, "APPROVED", sha);
	commitToMain(world, theirs);
	turnOn(world, true);
	// The factory reads what the pull request changes to decide who can do it.
	github.beforeNext("PUT", `/pulls/${pull.number}/merge`, async () => {
		if (isPushed)
			github.beforeNext("GET", `/compare/main...${sha}`, async () => {
				world.push();
			});
	});
	await world.tell("schedule");
	expect(asked(world)).toHaveLength(1);
	expect(world.labels()).toEqual([state]);
	expect(world.given.some((run) => run.includes(" rework "))).toBe(false);
});
