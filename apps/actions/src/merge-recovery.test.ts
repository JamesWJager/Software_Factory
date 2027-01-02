import { expect, it, vi } from "vitest";
import {
	asked,
	audited,
	one,
	said,
	setLevel,
	slot,
	turnOn,
	two,
	type World,
} from "../../../tests/support/merge-world.js";

// Each test starts many Git processes, which take longer on a busy machine.
vi.setConfig({ testTimeout: 60_000 });

/** Lets enough time pass for GitHub to show what became of a merge. */
function later({ github }: World, minutes = 16) {
	const line = github.recorded("line.json");
	const at = new Date(Date.parse(line.merging.at) - minutes * 60_000);
	github.record("line.json", {
		...line,
		merging: { ...line.merging, at: at.toISOString() },
	});
}
const mergePath = ({ number }: { number: number }) => `/pulls/${number}/merge`;
/** GitHub gives no answer, and merges nothing. */
const fail = ({ github, pull }: World) =>
	github.refuse("PUT", mergePath(pull), () => ({
		status: 502,
		headers: {},
		body: { message: "Server Error" },
	}));
/** Stops the job before it can write down what GitHub answered. */
async function stopAfterMerge(world: World) {
	const { github, pull } = world;
	const isOver = { value: false };
	const probe = () => {
		isOver.value ||= pull.merged;
		github.failures.push(probe);
		return isOver.value ? Error("The job was stopped") : undefined;
	};
	github.failures.push(probe);
	await world.tell("schedule").catch(() => {});
	github.failures.splice(0);
}

it("finds a merge whose answer got lost, and checks it once", async () => {
	const world = await two();
	const { github, first } = world;
	turnOn(world, true);
	github.loseAnswerTo("PUT", mergePath(first));
	await world.tell("schedule");
	expect(first.merged).toBe(true);
	expect(asked(world)).toHaveLength(1);
	expect(world.labels(7)).toEqual(["verifying"]);
	expect(github.issues.get(7)?.state).toBe("open");
	expect(audited(world, 7).at(-1)).toMatchObject({
		outcome: "merged",
		mergeCommit: github.branch("main"),
	});
	expect(slot(world)).toBeUndefined();
});

it("finds a merge of a job that was stopped before it heard the answer", async () => {
	const world = await two();
	const { github, first, second } = world;
	turnOn(world, true);
	await stopAfterMerge(world);
	expect(first.merged).toBe(true);
	expect(slot(world)).toMatchObject({ ticket: 7 });
	const mergeCommit = github.branch("main");

	// The switch is for new merges. What happened is written down anyway.
	turnOn(world, false);
	await world.tell("schedule");
	expect(slot(world)).toBeUndefined();
	expect(world.records(7).record).toMatchObject({ mergeCommit });
	await world.settle();
	expect(world.records(7).verifications).toHaveLength(1);
	expect(github.issues.get(7)?.state).toBe("closed");
	expect(asked(world)).toMatchObject([{ pullRequest: first.number }]);
	turnOn(world, true);
	await world.tell("schedule");
	expect(asked(world).at(-1)?.pullRequest).toBe(second.number);
});

it("asks for nothing until it is clear that nothing was merged, and then decides anew", async () => {
	const world = await two();
	const { github, first, second } = world;
	turnOn(world, true);
	fail(world);
	await world.tell("schedule");
	expect(asked(world)).toHaveLength(1);
	expect(slot(world)).toMatchObject({ pullRequest: first.number });
	expect(said(world, first.number)[0]).toContain(
		"is merging this pull request",
	);
	expect(said(world, second.number)[0]).toMatch(
		/\*\*Another merge:\*\* the factory is merging pull request/,
	);
	// GitHub may still be at it.
	later(world, 10);
	await world.tell("schedule");
	expect(asked(world)).toHaveLength(1);

	github.refuse("PUT", mergePath(first), () => ({
		status: 405,
		headers: {},
		body: { message: "Not now" },
	}));
	later(world);
	await world.tell("schedule");
	expect(audited(world, 7)).toMatchObject([
		{ type: "merge-planned" },
		{ outcome: "not-merged" },
		{ type: "merge-planned" },
		{ outcome: "refused", detail: 'GitHub said "Not now"' },
	]);
	expect(asked(world).at(-1)?.pullRequest).toBe(second.number);
});

it("does not merge a newer commit on the old decision", async () => {
	const world = await one();
	const { github } = world;
	const old = world.head();
	turnOn(world, true);
	fail(world);
	await world.tell("schedule");
	const pushed = world.push();
	github.checksOf = (sha) =>
		sha === pushed
			? [{ name: "ci", status: "in_progress", conclusion: null }]
			: [{ name: "ci" }];
	later(world);
	await world.tell("schedule");
	await world.settle();
	expect(slot(world)).toBeUndefined();
	// The new commit first needs its own checks and reviews.
	expect(world.labels()).toEqual(["in-review"]);
	expect(asked(world)).toMatchObject([{ sha: old }]);
});

it("gives a person what it cannot settle, and waits for that", async () => {
	const world = await two();
	const { github, first, second } = world;
	const head = world.head();
	turnOn(world, true);
	await stopAfterMerge(world);
	// GitHub shows the commit on the branch, and the pull request as open.
	Object.assign(first, { state: "open", merged: false });
	await world.tell("schedule");
	expect(world.labels(7)).toEqual(["ready-to-merge"]);
	later(world);
	await world.tell("schedule");
	expect(world.labels(7)).toEqual(["ready-for-human"]);
	expect(github.said(7).join("\n")).toMatch(
		new RegExp(
			`asked GitHub to merge pull request ${first.number}, and nothing shows for sure[\\s\\S]*${head} is on main[\\s\\S]*Close this ticket if its work is there`,
		),
	);
	expect(said(world, first.number)[0]).toContain(
		"Nobody knows whether this pull request was merged",
	);
	expect(said(world, second.number)[0]).toMatch(
		/nobody knows whether pull request \d+ was merged. Somebody has to look at it, as ticket 7 says/,
	);
	const notices = github.said(7).length;
	await world.tell("schedule");
	expect(github.said(7)).toHaveLength(notices);
	expect(asked(world)).toHaveLength(1);

	github.close(7, "owner");
	await world.tell("schedule");
	expect(audited(world, 7).at(-1)).toMatchObject({
		outcome: "settled-by-person",
	});
	expect(asked(world).at(-1)?.pullRequest).toBe(second.number);
});

it("keeps waiting when somebody without a say closes the ticket of such a merge", async () => {
	const world = await two();
	const { github, first } = world;
	turnOn(world, true);
	await stopAfterMerge(world);
	Object.assign(first, { state: "open", merged: false });
	// The first time, nobody has been asked yet to look at it.
	for (const isStuck of [undefined, true]) {
		github.close(7, "reporter");
		if (!isStuck) later(world);
		await world.tell("schedule");
		expect(github.issues.get(7)?.state).toBe("open");
		expect(github.said(7).join("\n")).toContain("nothing shows for sure");
		expect(slot(world)).toMatchObject({ ticket: 7, isStuck: true });
	}
	expect(asked(world)).toHaveLength(1);
});

it("tells the owner about such a merge also when they closed its ticket before", async () => {
	const world = await two();
	const { github, first } = world;
	turnOn(world, true);
	await stopAfterMerge(world);
	Object.assign(first, { state: "open", merged: false });
	github.close(7, "owner");
	later(world);
	await world.tell("schedule");
	expect(github.said(7).join("\n")).toContain("nothing shows for sure");
	// What they did before they knew does not count, so they get it once more.
	await world.tell("schedule");
	expect(github.issues.get(7)?.state).toBe("open");
	expect(slot(world)).toMatchObject({ isStuck: true });
	expect(asked(world)).toHaveLength(1);
	github.close(7, "owner");
	await world.tell("schedule");
	expect(audited(world, 7).at(-1)).toMatchObject({
		outcome: "settled-by-person",
	});
});

it("goes on with a ticket that a person handed back after such a merge", async () => {
	const world = await one();
	const { github, pull } = world;
	const main = github.branch("main") ?? "";
	turnOn(world, true);
	await stopAfterMerge(world);
	Object.assign(pull, { state: "open", merged: false });
	later(world);
	await world.tell("schedule");
	// The person finds that the branch lost the commit again.
	github.refs.set("refs/heads/main", main);
	await world.run(world.authorize());
	await world.settle();
	expect(pull.merged).toBe(true);
	expect(asked(world)).toHaveLength(2);
});

it("notices a merge by a person while it waits for an answer", async () => {
	const world = await one();
	turnOn(world, true);
	fail(world);
	await world.tell("schedule");
	const mergeCommit = world.merge();
	await world.tell("schedule");
	expect(slot(world)).toBeUndefined();
	expect(world.records(7).record).toMatchObject({ mergeCommit });
	expect(audited(world, 7).at(-1)).toMatchObject({
		outcome: "merged",
		by: "owner",
	});
});

it("settles a merge after the level was lowered", async () => {
	const world = await one();
	turnOn(world, true);
	await stopAfterMerge(world);
	setLevel(world, 3);
	await world.tell("schedule");
	expect(slot(world)).toBeUndefined();
	await world.settle();
	expect(world.github.issues.get(7)?.state).toBe("closed");
});
