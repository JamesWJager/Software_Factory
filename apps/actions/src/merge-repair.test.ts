import { expect, it, vi } from "vitest";
import {
	another,
	asked,
	commitToMain,
	one,
	said,
	turnOn,
	type World,
} from "../../../tests/support/merge-world.js";

// Each test starts many Git processes, which take longer on a busy machine.
vi.setConfig({ testTimeout: 60_000 });

/**
 * Two finished pull requests. The first is merged and breaks the default
 * branch, which stays broken until the ticket for the repair is merged.
 */
async function broken(settings: object = {}) {
	const world = await one({
		autonomyLevel: 4,
		pullRequests: { mergeInto: "main" },
		...settings,
	});
	const { github } = world;
	const waiting = await another(world, 3);
	const healthy = new Set([github.branch("main")]);
	const bad = { name: "ci", conclusion: "failure" };
	github.checksOf = (sha) =>
		github.commits.get(sha)?.message.startsWith("Merge pull request") &&
		!healthy.has(sha)
			? [bad]
			: [{ name: "ci" }];
	turnOn(world, true);
	await world.tell("schedule");
	await world.settle();
	const open = [...github.issues.values()].filter(
		({ state }) => state === "open",
	);
	const repair = open.find(({ title }) => title.startsWith("Repair the"));
	const notice = open.find(({ title }) => title.includes("paused merges"));
	return {
		...world,
		waiting,
		healthy,
		repair: repair?.number ?? 0,
		notice: notice?.number ?? 0,
	};
}
/** A person approves the work, and agents do it. */
async function doRepair(world: World & { repair: number }) {
	const before = new Set(world.github.pulls.keys());
	await world.run(world.authorize(world.repair));
	await world.settle("ready-to-merge");
	await world.settle();
	const pull = [...world.github.pulls.values()].find(
		({ number }) => !before.has(number),
	);
	if (!pull) throw Error("Nothing was published");
	return pull;
}

it("stops ordinary merges when one breaks the default branch, and lets the repair through", async () => {
	const world = await broken();
	const { github, pull, waiting, healthy, notice } = world;
	expect(pull.merged).toBe(true);
	expect(notice).toBeGreaterThan(0);
	await world.tell("schedule");
	expect(asked(world)).toMatchObject([{ pullRequest: pull.number }]);
	expect(said(world, waiting.number)[0]).toContain("**Pause:**");

	turnOn(world, false);
	const repair = await doRepair(world);
	// The switch stops repairs as well.
	expect(world.labels(world.repair)).toEqual(["ready-to-merge"]);
	await world.tell("schedule");
	expect(asked(world)).toHaveLength(1);
	expect(said(world, repair.number)[0]).toMatch(
		/next in line[\s\S]*MERGE_ENABLED/,
	);

	turnOn(world, true);
	await world.tell("schedule");
	expect(asked(world).at(-1)?.pullRequest).toBe(repair.number);
	healthy.add(github.branch("main"));
	await world.settle();
	await world.tell("schedule");
	await world.settle();
	expect(github.issues.get(world.repair)?.state).toBe("closed");
	expect(github.issues.get(7)?.state).toBe("closed");

	// The branch works again, but only a person ends the pause.
	expect(asked(world)).toHaveLength(2);
	github.close(notice, "reporter");
	await world.tell("issues", {
		action: "closed",
		issue: { ...github.issues.get(notice) },
	});
	await world.tell("schedule");
	expect(github.issues.get(notice)?.state).toBe("open");
	expect(asked(world)).toHaveLength(2);
	github.close(notice, "owner");
	await world.tell("issues", {
		action: "closed",
		issue: { ...github.issues.get(notice) },
	});
	await world.settle();
	expect(asked(world).at(-1)?.pullRequest).toBe(waiting.number);
});

it("asks for the same checks and reviews before it merges a repair", async () => {
	const world = await broken();
	const { github } = world;
	turnOn(world, false);
	const repair = await doRepair(world);
	github.review(repair.number, "CHANGES_REQUESTED", repair.head.sha ?? "");
	turnOn(world, true);
	await world.tell("schedule");
	expect(asked(world)).toHaveLength(1);
});

it("holds a repair back like any other change once the broken work is fine some other way", async () => {
	const world = await broken();
	const { github, healthy } = world;
	turnOn(world, false);
	const repair = await doRepair(world);
	// Somebody repaired the branch by hand, so the first ticket is done.
	healthy.add(commitToMain(world, { "fix.md": "x" }));
	await world.tell("schedule");
	await world.settle();
	expect(github.issues.get(7)?.state).toBe("closed");
	turnOn(world, true);
	await world.tell("schedule");
	expect(asked(world)).toHaveLength(1);
	expect(said(world, repair.number)[0]).toContain("**Pause:**");
});

it("holds a repair back once the owner closed the ticket of the broken work", async () => {
	const world = await broken();
	turnOn(world, false);
	const repair = await doRepair(world);
	world.github.close(7, "owner");
	turnOn(world, true);
	await world.tell("schedule");
	expect(asked(world)).toHaveLength(1);
	expect(said(world, repair.number)[0]).toContain("**Pause:**");
});

it("puts a repair before the others while the project's limit for failed merges is not reached", async () => {
	const world = await broken({ breakers: { failedVerifications: 9 } });
	const { pull, waiting, notice } = world;
	// Without a pause the others go on, as the project chose.
	expect(notice).toBe(0);
	expect(asked(world).map(({ pullRequest }) => pullRequest)).toEqual([
		pull.number,
		waiting.number,
	]);
	turnOn(world, false);
	const third = await another(world, 5);
	const repair = await doRepair(world);
	expect(said(world, third.number)[0]).toMatch(
		/number 2 in line[\s\S]*A repair of the default branch goes before the others/,
	);
	turnOn(world, true);
	await world.tell("schedule");
	expect(asked(world).at(-1)?.pullRequest).toBe(repair.number);
});
