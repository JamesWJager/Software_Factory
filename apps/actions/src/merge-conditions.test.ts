import { readFileSync, writeFileSync } from "node:fs";
import { expect, it, vi } from "vitest";
import { reviewed } from "../../../tests/support/factory-world.js";
import {
	afterPlan,
	another,
	asked,
	audited,
	merging,
	one,
	said,
	slot,
	turnOn,
	two,
	type World,
} from "../../../tests/support/merge-world.js";

// Each test starts many Git processes, which take longer on a busy machine.
vi.setConfig({ testTimeout: 60_000 });

const mergePath = ({ number }: { number: number }) => `/pulls/${number}/merge`;
const answer = (status: number, message: string) => () => ({
	status,
	headers: {},
	body: { message },
});
/** The checks of the first merge have this result, and all others pass. */
function afterFirstMerge({ github, pull }: World, result: object) {
	github.checksOf = (sha) => [
		{ name: "ci", ...(sha === pull.merge_commit_sha ? result : {}) },
	];
}
const pending = { status: "in_progress", conclusion: null };
/** Somebody comments on a pull request, which starts the factory for it. */
const comment = (world: World, { number }: { number: number }) =>
	world.tell("issue_comment", {
		action: "created",
		issue: { ...world.github.issueLike(number), pull_request: {} },
	});

it.each([
	["still run", pending],
	["failed", { conclusion: "failure" }],
])("opens a ticket again that its author closed while the checks of its merge %s", async (_, result) => {
	const world = await two();
	const { github, first } = world;
	afterFirstMerge(world, pending);
	turnOn(world, true);
	await world.tell("schedule");
	expect(first.merged).toBe(true);

	afterFirstMerge(world, result);
	github.close(7, "reporter");
	await world.tell("schedule");
	expect(github.issues.get(7)?.state).toBe("open");
	expect(github.said(7).join("\n")).toContain("opened this ticket again");
	if (result === pending) {
		expect(asked(world)).toHaveLength(1);
		afterFirstMerge(world, {});
		await world.tell("schedule");
		expect(github.issues.get(7)?.state).toBe("closed");
		expect(asked(world)).toHaveLength(2);
	} else
		expect(world.records(7).verifications).toMatchObject([{ passed: false }]);
});

it("waits for the checks of a merge also when the owner closed its ticket", async () => {
	const world = await two();
	const { github } = world;
	afterFirstMerge(world, pending);
	turnOn(world, true);
	await world.tell("schedule");
	github.close(7, "owner");
	await world.tell("schedule");
	expect(github.issues.get(7)?.state).toBe("closed");
	expect(asked(world)).toHaveLength(1);
	expect(said(world, world.second.number)[0]).toContain("have not ended");
	// A check without a result can still get one, for a while.
	afterFirstMerge(world, { conclusion: "cancelled" });
	// What the owner decided counts, also when they lose their access later.
	github.permissions.delete("owner");
	await world.tell("schedule");
	expect(asked(world)).toHaveLength(1);
	const ticket = world.records(7);
	github.record("tickets/7.json", {
		...ticket,
		waiting: { ...ticket.waiting, since: "2026-01-01T00:00:00.000Z" },
	});
	await world.tell("schedule");
	expect(github.issues.get(7)?.state).toBe("closed");
	expect(asked(world)).toHaveLength(2);
});

it("opens a ticket again that words in a commit closed, without calling for a person", async () => {
	const world = await one();
	const { github } = world;
	github.checksOf = () => [{ name: "ci", ...pending }];
	const mergeCommit = world.merge();
	github.close(7, "owner", mergeCommit);
	await world.tell("schedule");
	expect(github.issues.get(7)?.state).toBe("open");
	expect(world.labels()).toEqual(["verifying"]);
	expect(github.said(7).join("\n")).not.toContain("A human has to take over");
});

it("leaves tickets alone that were closed before the project let the factory merge", async () => {
	const world = await one({ autonomyLevel: 3 });
	const { github, checkout } = world;
	github.checksOf = () => [{ name: "ci", ...pending }];
	world.merge();
	await world.tell("schedule");
	github.close(7, "reporter");
	await world.tell("schedule");
	const path = `${checkout}/.factory/config.yml`;
	writeFileSync(
		path,
		`${readFileSync(path, "utf8").replace("autonomyLevel: 3", "autonomyLevel: 4")}\npullRequests:\n  mergeInto: main\n`,
	);
	github.checksOf = () => [{ name: "ci" }];
	const second = await another(world, 3);
	turnOn(world, true);
	await world.tell("schedule");
	expect(github.issues.get(7)?.state).toBe("closed");
	expect(second.merged).toBe(true);
});

it("does not merge into another branch to which somebody moves the pull request meanwhile", async () => {
	const world = await one();
	const { github, pull } = world;
	turnOn(world, true);
	// As late as the factory can still see it: while it reads the branch rule.
	afterPlan(world, () =>
		github.beforeNext("GET", "/rulesets/1", async () => {
			Object.assign(pull, { base: { ref: "production" } });
		}),
	);
	await world.tell("schedule");
	expect(pull.base.ref).toBe("production");
	expect(asked(world)).toEqual([]);
	expect(audited(world, 7).at(-1)).toMatchObject({
		outcome: "refused",
		detail: "it goes into production and not into main",
	});
});

it("does not merge a change whose ticket was edited, until somebody approves the new words", async () => {
	const world = await one(merging, undefined, [reviewed(), reviewed()]);
	const { github, pull } = world;
	Object.assign(github.issues.get(7) ?? {}, { body: "Do something else." });
	turnOn(world, true);
	await world.tell("schedule");
	expect(asked(world)).toEqual([]);
	expect(said(world, pull.number)[0]).toContain(
		"somebody changed the words of its ticket",
	);
	const reviews = world.records(7).reviews.length;
	await world.run(world.authorize());
	await world.settle();
	expect(world.records(7).reviews.length).toBeGreaterThan(reviews);
	expect(asked(world)).toHaveLength(1);
});

it("wants a person's approval when the checks have no result any more", async () => {
	const world = await one();
	const { github, pull } = world;
	github.checksOf = () => [];
	turnOn(world, true);
	await world.tell("schedule");
	expect(asked(world)).toEqual([]);
	expect(said(world, pull.number)[0]).toContain("nobody approved it");
	github.review(pull.number, "APPROVED", world.head());
	await comment(world, pull);
	expect(asked(world)).toHaveLength(1);
});

it("lets the others go ahead when it cannot read one of them", async () => {
	const world = await two();
	const { github, first, second } = world;
	github.refuse(
		"GET",
		`/pulls/${first.number}/reviews`,
		answer(403, "Resource not accessible by integration"),
	);
	turnOn(world, true);
	// The job fails, so that somebody notices.
	await world.tell("schedule").catch(() => {});
	expect(said(world, first.number)[0]).toContain("could not be read");
	await world.tell("schedule").catch(() => {});
	expect(asked(world)).toMatchObject([{ pullRequest: second.number }]);
});

it.each([
	["Base branch was modified. Review and try the merge again.", 405],
	["You have exceeded a secondary rate limit", 429],
])("keeps the turn of the first one when GitHub only says to try later: %s", async (text, status) => {
	const world = await two();
	const { github, first } = world;
	github.refuse("PUT", mergePath(first), answer(status, text));
	turnOn(world, true);
	await world.tell("schedule");
	expect(new Set(asked(world).map(({ pullRequest }) => pullRequest))).toEqual(
		new Set([first.number]),
	);
	expect(audited(world, 7).at(-1)).toMatchObject({ outcome: "withdrawn" });
	expect(slot(world)).toBeUndefined();
});

it("asks again at once when something happens on a pull request that GitHub refused", async () => {
	const world = await one();
	const { github, pull } = world;
	let isApproved = false;
	const text = "At least 1 approving review is required";
	github.failures.push(function refuse({ method, path }) {
		if (!isApproved) github.failures.push(refuse);
		return !isApproved && method === "PUT" && path.endsWith("/merge")
			? answer(405, text)()
			: undefined;
	});
	turnOn(world, true);
	await world.tell("schedule");
	await world.tell("schedule");
	expect(said(world, pull.number)[0]).toContain(text);
	expect(audited(world, 7)).toHaveLength(2);
	isApproved = true;
	await comment(world, pull);
	expect(pull.merged).toBe(true);
});

it("says so when the repository allows no merge commits", async () => {
	const world = await one();
	world.github.allowsMergeCommits = false;
	turnOn(world, true);
	await world.tell("schedule");
	expect(said(world, world.pull.number)[0]).toContain(
		"Merge commits are not allowed on this repository",
	);
});
