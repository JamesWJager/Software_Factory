import { readFileSync, writeFileSync } from "node:fs";
import { afterEach, expect, it, vi } from "vitest";
import {
	published,
	reviewed,
	ticket,
	works,
} from "../../../tests/support/factory-world.js";

// Each test starts many Git processes, which take longer on a busy machine.
vi.setConfig({ testTimeout: 60_000 });

type World = Awaited<ReturnType<typeof published>>;
const level4 = { autonomyLevel: 4 };
const mergeCheck = "Factory / merge-eligibility";

/** Turns on the rule that setup proposes. */
function protect(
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
const said = ({ github }: World, pullRequest: number) =>
	(github.comments.get(pullRequest) ?? [])
		.map(({ body }) => body)
		.filter((body) => body.startsWith("<!-- factory:merge-order -->"));

const worlds: World[] = [];
/** Whatever a test sets, nothing asks GitHub to change the default branch. */
afterEach(() => {
	for (const { github } of worlds.splice(0)) {
		const asked = github.writes.filter(({ path, body }) => {
			const words = JSON.stringify(body ?? "");
			return (
				/\/merge$|\/auto-merge|heads\/main/.test(path) ||
				(path.endsWith("/merges") && /"base":"main"/.test(words)) ||
				/mergePullRequest|AutoMerge|enqueuePullRequest|heads\/main/.test(words)
			);
		});
		expect(asked).toEqual([]);
	}
});

/** Another ticket, with a pull request of its own that is ready to merge. */
async function another(world: World, number: number) {
	const before = new Set(world.github.pulls.keys());
	world.github.addIssue(number, {
		...ticket,
		body: `${ticket.body} (${number})`,
	});
	await world.run(world.authorize(number));
	await world.settle();
	const pull = [...world.github.pulls.values()].find(
		(found) => !before.has(found.number),
	);
	if (!pull) throw Error("Nothing was published");
	return pull;
}
const change = [works, reviewed(), reviewed()];
/** Two pull requests, the one of ticket 7 ready first. */
async function two(settings: object = level4) {
	const world = await published(
		[reviewed(), reviewed(), ...Array(4).fill(change).flat()],
		settings,
	);
	worlds.push(world);
	protect(world);
	await world.settle();
	const second = await another(world, 3);
	return { ...world, first: world.pull, second };
}

it("says on each finished pull request when its turn would be, and merges none", async () => {
	const world = await two();
	const { first, second } = world;
	expect(world.labels(7)).toEqual(["ready-to-merge"]);
	expect(world.labels(3)).toEqual(["ready-to-merge"]);
	// The ticket with the lower number was ready later.
	expect(said(world, first.number)).toEqual([
		expect.stringContaining("This pull request is next in line to merge"),
	]);
	expect(said(world, second.number)).toEqual([
		expect.stringMatching(
			new RegExp(
				`This pull request is number 2 in line[\\s\\S]*pull request ${first.number}, then pull request ${second.number}`,
			),
		),
	]);
	for (const { number } of [first, second])
		expect(said(world, number)[0]).toContain("It merges nothing");

	const before = structuredClone([...world.github.comments]);
	await world.tell("schedule");
	await world.tell("issue_comment", {
		action: "created",
		issue: { ...world.github.issues.get(7) },
	});
	expect([...world.github.comments]).toEqual(before);
	expect([first, second].map(({ state }) => state)).toEqual(["open", "open"]);
});

/** One pull request that is ready to merge. */
async function one(settings: object = level4, work = works) {
	const world = await published(Array(6).fill(reviewed()), settings, work);
	worlds.push(world);
	protect(world);
	await world.settle();
	return world;
}
const migration = {
	...works,
	edit: { ...works.edit, "db/migrations/1.sql": "drop table a;\n" },
};
/** What the pull request says after the factory looked again. */
async function saidNext(world: World, pull = world.pull) {
	await world.tell("schedule");
	expect(said(world, pull.number)).toHaveLength(1);
	return said(world, pull.number)[0] ?? "";
}

it("leaves merges to people at every lower level, and says so on the check", async () => {
	const world = await one({ autonomyLevel: 3 });
	expect(world.labels()).toEqual(["ready-to-merge"]);
	expect(said(world, world.pull.number)).toEqual([]);
	expect(world.github.recorded("line.json")).toBeNull();
	expect(world.checks("merge-eligibility").at(-1)).toMatchObject({
		conclusion: "success",
		output: {
			summary: expect.stringContaining(
				"The project is at autonomy level 3, which leaves the merge to people.",
			),
		},
	});
});

it("says that the switch for merges is off, and goes on when it is on again", async () => {
	const world = await one();
	const { github, pull } = world;
	expect(said(world, pull.number)[0]).toContain("Nothing holds it back");
	github.variables.put("MERGE_ENABLED", "false");
	const notes = await world.tell("schedule");
	expect(notes.join("\n")).toContain(
		'The factory merges nothing by itself: MERGE_ENABLED is "false"',
	);
	expect(said(world, pull.number)).toEqual([
		expect.stringMatching(
			/next in line to merge, but something holds it back[\s\S]*\*\*Switch:\*\* .*MERGE_ENABLED is "false"/,
		),
	]);
	// Everything else goes on.
	expect(world.labels()).toEqual(["ready-to-merge"]);
	github.variables.put("MERGE_ENABLED", "true");
	expect(await saidNext(world)).toContain("Nothing holds it back");
});

it("takes a switch with a typing mistake for off, and has somebody look", async () => {
	const world = await one();
	world.github.variables.put("MERGE_ENABLED", "ture");
	await expect(world.tell("schedule")).rejects.toThrow(
		'MERGE_ENABLED is "ture"',
	);
	expect(said(world, world.pull.number)[0]).toContain(
		'neither "true" nor "false"',
	);
});

it("counts a switch that it cannot read as off, and says so", async () => {
	const world = await one();
	world.github.refuse("GET", "/actions/variables/MERGE_ENABLED", () => ({
		status: 403,
		headers: {},
		body: { message: "Resource not accessible by integration" },
	}));
	await expect(world.tell("schedule")).rejects.toThrow(
		"cannot read the switch MERGE_ENABLED",
	);
	expect(said(world, world.pull.number)[0]).toContain(
		"did not let the factory read MERGE_ENABLED",
	);
});

it.each([
	["no rule", ({ github }: World) => void github.rulesets.splice(0)],
	[
		"a rule that is turned off",
		({ github }: World) =>
			void Object.assign(github.rulesets[0] ?? {}, { enforcement: "disabled" }),
	],
	[
		"a check that any App could report",
		(world: World) => protect(world, { appId: 15368 }),
	],
])("names a missing branch rule: %s", async (_, change) => {
	const world = await one();
	change(world);
	expect(await saidNext(world)).toMatch(
		/\*\*Branch rule:\*\* no active rule for `main` requires the check `Factory \/ merge-eligibility` from the review App/,
	);
});

it.each([
	[false, "Turn that off in the rule"],
	[true, 'Turn on "Require branches to be up to date before merging"'],
])("names a branch rule that does not fit requireUpToDate: %j", async (requireUpToDate, advice) => {
	const world = await one({ ...level4, pullRequests: { requireUpToDate } });
	protect(world, { strict: !requireUpToDate });
	expect(await saidNext(world)).toContain(advice);
	protect(world, { strict: requireUpToDate });
	expect(await saidNext(world)).toContain("Nothing holds it back");
});

it("says so where GitHub offers no rules", async () => {
	const world = await one();
	world.github.refuse("GET", "/rules/branches/main", () => ({
		status: 403,
		headers: {},
		body: { message: "Upgrade to GitHub Pro or make this repository public" },
	}));
	expect(await saidNext(world)).toContain("may need a paid plan");
});

it("waits for a person's approval of exactly the latest commit", async () => {
	const world = await one(level4, migration);
	const { github, pull } = world;
	expect(world.labels()).toEqual(["needs-approval"]);
	expect(said(world, pull.number)).toEqual([
		expect.stringMatching(
			new RegExp(
				`not in line to merge yet[\\s\\S]*\\*\\*Approval:\\*\\* .*approve commit ${world.head()}`,
			),
		),
	]);
	github.review(pull.number, "APPROVED", world.head());
	expect(await saidNext(world)).toContain("next in line to merge");
});

it("keeps the place of a pull request whose checks run again", async () => {
	const world = await two();
	const { github, first, second } = world;
	const head = world.head();
	github.checksOf = (sha) =>
		sha === head
			? [{ name: "ci", status: "in_progress", conclusion: null }]
			: [{ name: "ci" }];
	await world.tell("schedule");
	await world.settle();
	expect(said(world, first.number)[0]).toMatch(
		/not in line to merge yet[\s\S]*\*\*Checks:\*\*/,
	);
	expect(said(world, second.number)[0]).toContain("next in line to merge");
	github.checksOf = () => [{ name: "ci" }];
	await world.tell("schedule");
	await world.run(
		world.workflow("repository_dispatch", {
			action: "factory-work",
			client_payload: { ticket: 7 },
		}),
	);
	await world.settle();
	expect(said(world, first.number)[0]).toContain("next in line to merge");
	expect(said(world, second.number)[0]).toContain("number 2 in line");
});

it("keeps the place of a pull request that gets a new commit", async () => {
	const world = await two();
	world.push();
	await world.tell("schedule");
	await world.settle();
	expect(world.labels(7)).toEqual(["ready-to-merge"]);
	expect(said(world, world.first.number)[0]).toContain("next in line");
});

it("goes by the number when two were ready at the same moment", async () => {
	const world = await two();
	const { github, first, second } = world;
	const line = github.recorded("line.json");
	const since = line.places[0].since;
	github.record("line.json", {
		...line,
		places: line.places.map((place: object) => ({ ...place, since })).reverse(),
	});
	expect(first.number).toBeLessThan(second.number);
	expect(await saidNext(world, first)).toContain("next in line");
	expect(said(world, second.number)[0]).toContain("number 2 in line");
});

it("waits until the checks of the last merge have ended", async () => {
	const world = await two();
	const { github, first, second } = world;
	const merged = world.merge();
	github.checksOf = (sha) =>
		sha === merged
			? [{ name: "ci", status: "in_progress", conclusion: null }]
			: [{ name: "ci" }];
	await world.tell("schedule");
	await world.settle();
	expect(said(world, first.number)[0]).toContain("was merged");
	expect(said(world, second.number)[0]).toMatch(
		new RegExp(
			`next in line to merge, but[\\s\\S]*\\*\\*Another merge:\\*\\* pull request ${first.number} was merged`,
		),
	);
	github.checksOf = () => [{ name: "ci" }];
	await world.tell("schedule");
	expect(world.github.issues.get(7)?.state).toBe("closed");
	expect(await saidNext(world, second)).toContain("Nothing holds it back");
	// What was merged needs no further look.
	expect(github.recorded("line.json").places).toMatchObject([{ ticket: 3 }]);
});

it("holds all but the repair while merges are paused", async () => {
	const world = await two();
	const { github, first, second } = world;
	const at = new Date().toISOString();
	const detail = "ci failed";
	github.record("operations.json", {
		version: 1,
		problems: [],
		pauses: [
			{
				id: "p1",
				breaker: "failedVerifications",
				operations: ["merge"],
				at,
				problems: [{ breaker: "failedVerifications", at, ticket: 9, detail }],
			},
		],
	});
	github.record("tickets/3.json", { ...world.records(3), isRepair: true });
	expect(await saidNext(world, first)).toMatch(
		/keeps its place in line, but merges are paused[\s\S]*\*\*Pause:\*\*/,
	);
	expect(said(world, second.number)[0]).toContain(
		"This pull request is next in line to merge.",
	);
});

/** The owner changes the level on the default branch. */
function setLevel({ checkout }: World, level: number) {
	const path = `${checkout}/.factory/config.yml`;
	const config = readFileSync(path, "utf8");
	writeFileSync(
		path,
		config.replace(/autonomyLevel: \d/, `autonomyLevel: ${level}`),
	);
}

it("shows no order at a lower level, and the same one again afterwards", async () => {
	const world = await two();
	const { first, second } = world;
	const runs = world.given.length;
	const look = async (level: number) => {
		setLevel(world, level);
		await world.tell("schedule");
		await world.settle();
		return [first, second].map(({ number }) => said(world, number)[0]);
	};
	for (const text of await look(3))
		expect(text).toContain("at autonomy level 3, which leaves merges");
	const [one, other] = await look(4);
	expect(one).toContain("next in line to merge");
	expect(other).toContain("number 2 in line");
	// Changing the level decides again, but pays for no review.
	expect(world.given).toHaveLength(runs);
});

it("counts a merge from before the level was raised", async () => {
	const world = await two({ autonomyLevel: 3 });
	const { github, first, second } = world;
	const merged = world.merge();
	github.checksOf = (sha) =>
		sha === merged
			? [{ name: "ci", status: "in_progress", conclusion: null }]
			: [{ name: "ci" }];
	await world.tell("schedule");
	await world.settle();
	expect(world.labels(7)).toEqual(["verifying"]);
	setLevel(world, 4);
	await world.tell("schedule");
	await world.settle();
	expect(said(world, second.number)[0]).toContain(
		`pull request ${first.number} was merged, and the checks`,
	);
});

it("waits for a person when nothing shows whether the last merge works", async () => {
	const world = await two();
	const { github, first, second } = world;
	const merged = world.merge({ "other.md": "x" });
	github.checksOf = (sha) => (sha === merged ? [] : [{ name: "ci" }]);
	await world.tell("schedule");
	await world.settle();
	expect(world.labels(7)).toEqual(["ready-for-human"]);
	expect(await saidNext(world, second)).toContain(
		`pull request ${first.number} was merged, and nothing shows whether the result works. Somebody has to look at it and close ticket 7.`,
	);
	github.close(7, "owner");
	expect(await saidNext(world, second)).toContain("Nothing holds it back");
});

it("holds everything when it cannot read its own records of a ticket", async () => {
	const world = await two();
	world.github.record("tickets/7.json", { version: 99 });
	await expect(world.tell("schedule")).rejects.toThrow("#7");
	expect(said(world, world.second.number)[0]).toMatch(
		/\*\*Records:\*\* .*ticket 7/,
	);
});

it("corrects words that a job wrote before it was stopped", async () => {
	const world = await one();
	const { github, pull } = world;
	const comment = github.comments
		.get(pull.number)
		?.find(({ body }) => body.includes("merge-order"));
	if (!comment) throw Error("Nothing was said");
	const before = comment.body;
	comment.body = "<!-- factory:merge-order -->\nSomething older";
	expect(await saidNext(world)).toBe(before);
});

it.each([
	3, 4,
])("goes on with its work at level %i when the order cannot be read", async (autonomyLevel) => {
	const world = await published([reviewed(), reviewed()], { autonomyLevel });
	worlds.push(world);
	world.github.record("line.json", { version: 99 });
	const notes = await world.settle();
	expect(world.labels()).toEqual(["ready-to-merge"]);
	expect(notes.join("\n").includes("Invalid merge order document")).toBe(
		autonomyLevel === 4,
	);
});

it("says that a ticket waits for another one", async () => {
	const world = await one();
	const document = world.records(7) as { record: object };
	world.github.addIssue(5);
	world.github.blockers.set(7, [5]);
	world.github.record("tickets/7.json", {
		...document,
		record: { ...document.record, state: "blocked", blockedBy: [5] },
	});
	expect(await saidNext(world)).toContain("**Another ticket:** ticket 7");
});

it("says that a closed ticket has no turn", async () => {
	const world = await two();
	world.github.close(7, "owner");
	await world.tell("schedule");
	expect(said(world, world.first.number)[0]).toContain("Its ticket is closed");
	expect(said(world, world.second.number)[0]).toContain("next in line");
});
