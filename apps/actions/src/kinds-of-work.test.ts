import { expect, it, vi } from "vitest";
import type { GitHubRequest } from "../../../adapters/github/src/http.js";
import {
	finding,
	published,
	reviewed,
	setup,
	ticket,
	works,
} from "../../../tests/support/factory-world.js";

// Each test starts many Git processes, which take longer on a busy machine.
vi.setConfig({ testTimeout: 60_000 });

const coding = "IMPLEMENTATION_ENABLED";
const reviewing = "REVIEW_ENABLED";
const tickets = "TICKET_CREATION_ENABLED";
type World = ReturnType<typeof setup>;

/** Changes a switch the way a person does, at a moment of its own. */
function turn({ github }: World, name: string, value: string) {
	github.variables.put(name, value);
}
/** GitHub does not let the factory read a switch, until `failures` is empty. */
function hide({ github }: World, name: string) {
	const probe = ({ path }: GitHubRequest) => {
		github.failures.push(probe);
		return path.endsWith(`/actions/variables/${name}`)
			? {
					status: 403,
					headers: {},
					body: { message: "Resource not accessible by integration" },
				}
			: undefined;
	};
	github.failures.push(probe);
}
/** What an owner does after turning a switch on again. */
async function catchUp(world: World, state?: string) {
	await world.tell("workflow_dispatch");
	return world.settle(state);
}
const comments = ({ github }: World, number = 7) =>
	(github.comments.get(number) ?? []).map(({ body }) => body);
const audit = ({ github }: World, number = 7): { type: string }[] =>
	github.recorded(`audit/${number}.json`).entries;
/** Operations that a switch stopped, as the audit records tell it. */
const held = (world: World, number = 7) =>
	audit(world, number).filter(({ type }) => type === "held-back");

it("starts no agent that writes code while that is off, and then without a new approval", async () => {
	const world = setup([works]);
	const { github } = world;
	github.addIssue(7, ticket);
	turn(world, coding, "false");
	await world.run(world.authorize());
	const notes = await world.settle();
	expect(world.given).toEqual([]);
	// Everything before the code goes on.
	expect(world.labels()).toEqual(["ready-for-agent"]);
	expect(notes.join("\n")).toContain(
		'No agent starts to write code: IMPLEMENTATION_ENABLED is "false"',
	);
	// The ticket says so once, however often the factory looks again.
	await world.tell("schedule");
	await world.tell("schedule");
	expect(comments(world)).toEqual([
		expect.stringMatching(
			/This ticket waits, and needs no new approval.*IMPLEMENTATION_ENABLED is "false"/,
		),
	]);
	expect(held(world)).toEqual([
		{
			type: "held-back",
			at: expect.any(String),
			task: "implement",
			heldBy: {
				switch: "IMPLEMENTATION_ENABLED",
				value: "false",
				changedAt: github.variables.get(coding)?.updated_at,
			},
		},
	]);

	turn(world, coding, "true");
	await catchUp(world, "needs-rework");
	expect(world.labels()).toEqual(["in-review"]);
	expect(github.pulls.size).toBe(1);
});

it("keeps a change from becoming ready to merge while reviews are off", async () => {
	const world = await published([works, ...Array(4).fill(reviewed())]);
	const { github } = world;
	turn(world, reviewing, "false");
	const notes = await world.settle();
	await world.tell("schedule");
	expect(notes.join("\n")).toContain(
		'No agent starts a review: REVIEW_ENABLED is "false"',
	);
	expect(world.given).toHaveLength(1);
	expect(world.labels()).toEqual(["in-review"]);
	expect(world.checks("merge-eligibility").at(-1)?.conclusion).not.toBe(
		"success",
	);
	expect(comments(world).at(-1)).toContain("This ticket waits");
	expect(held(world)).toMatchObject([
		{ task: "review", revision: world.head(), heldBy: { value: "false" } },
	]);
	// Another ticket gets its code meanwhile.
	github.addIssue(8, { ...ticket, body: `${ticket.body} again` });
	await world.run(world.authorize(8));
	await world.settle();
	expect(world.labels(8)).toEqual(["in-review"]);

	turn(world, reviewing, "true");
	await catchUp(world);
	expect(world.labels()).toEqual(["ready-to-merge"]);
});

/** A reviewed change that a person is about to merge, which breaks a check. */
async function broken() {
	const world = await published([reviewed(), reviewed()]);
	await world.settle();
	const { github, tell } = world;
	const merge = () => {
		const commit = world.merge();
		const failure = [{ name: "ci", conclusion: "failure" }];
		github.checksOf = (sha) => (sha === commit ? failure : []) as [];
		return tell("pull_request_target", {
			pull_request: { head: { ref: "factory/ticket-7" } },
		});
	};
	return { ...world, merge };
}
const titles = ({ github }: World) =>
	[...github.issues.values()].map(({ title }) => title);

it("records a broken merge on its own ticket while new tickets are off", async () => {
	const world = await broken();
	turn(world, tickets, "false");
	await world.merge();
	expect(String(await world.settle())).toContain(
		'The factory opens no tickets: TICKET_CREATION_ENABLED is "false"',
	);
	// A person ends the pause on its own issue, so that one still opens.
	expect(titles(world)).toEqual(["Raise a", "The factory paused merges"]);
	expect(world.labels()).toEqual(["ready-for-human"]);
	const said = comments(world).find((text) => text.includes(tickets));
	expect(said).toMatch(/Checks failed on the merged commit .*: ci\./);
	expect(said).toContain('TICKET_CREATION_ENABLED is "false"');
	expect(said).toContain("nothing tracks the repair");
	expect(held(world)).toMatchObject([
		{
			task: "open-corrective-ticket",
			heldBy: { switch: tickets, value: "false" },
		},
	]);

	const { length } = comments(world);
	turn(world, tickets, "true");
	await catchUp(world);
	expect(comments(world)).toHaveLength(length);
	expect(titles(world)).toHaveLength(2);
});

it("opens the ticket for a repair later when it could not read the switch", async () => {
	const world = await broken();
	hide(world, tickets);
	await world.merge();
	await expect(world.settle()).rejects.toThrow(
		/The factory opens no tickets, because the factory cannot read the switch TICKET_CREATION_ENABLED/,
	);
	// Everything else about the broken merge is done.
	expect(titles(world)).toEqual(["Raise a", "The factory paused merges"]);
	expect(world.labels()).toEqual(["ready-for-human"]);
	expect(held(world)).toEqual([]);
	world.github.failures.splice(0);
	await world.tell("schedule");
	await world.tell("schedule");
	expect(titles(world).slice(2)).toEqual(["Repair the development branch: ci"]);
});

it.each([
	["a typing mistake", "flase", 'REVIEW_ENABLED is "flase"'],
	["nothing in it", "", 'REVIEW_ENABLED is ""'],
	["no access", undefined, "cannot read the switch REVIEW_ENABLED"],
])("holds reviews back for %s, and fails so that somebody looks", async (_, value, why) => {
	const world = await published([reviewed(), reviewed()]);
	if (value === undefined) hide(world, reviewing);
	else turn(world, reviewing, value);
	await expect(world.settle()).rejects.toThrow(why);
	expect(world.given).toHaveLength(1);
	expect(world.labels()).toEqual(["in-review"]);
	expect(held(world)).toHaveLength(value === undefined ? 0 : 1);

	world.github.failures.splice(0);
	turn(world, reviewing, "true");
	await catchUp(world);
	expect(world.labels()).toEqual(["ready-to-merge"]);
});

it("takes a correction for writing code, and publishes what was under way", async () => {
	const correction = {
		...works,
		edit: { "src/a.ts": "export const a = 3;\n" },
		output: { ...(works.output as object), disputes: [] },
	};
	const world = await published([
		...[reviewed(finding), reviewed()],
		...[correction, reviewed(), reviewed()],
	]);
	const { github } = world;
	// Both reviews are under way when somebody turns reviews and code off.
	const reviews = world.nextWork();
	await reviews.decide();
	await reviews.agent();
	turn(world, reviewing, "false");
	turn(world, coding, "false");
	await reviews.publish();
	expect(github.reviews.get(world.pull.number)).toHaveLength(2);
	await world.settle();
	expect(world.labels()).toEqual(["needs-rework"]);
	expect(world.given).toHaveLength(3);
	expect(held(world)).toMatchObject([
		{ task: "rework", heldBy: { switch: coding } },
	]);

	// The agent finishes its correction although code is turned off meanwhile.
	turn(world, coding, "true");
	await world.tell("workflow_dispatch");
	const rework = world.nextWork();
	await rework.decide();
	await rework.agent();
	turn(world, coding, "false");
	const before = world.head();
	await rework.publish();
	expect(world.head()).not.toBe(before);
	await world.settle();
	expect(world.labels()).toEqual(["in-review"]);

	turn(world, reviewing, "true");
	await catchUp(world);
	expect(world.labels()).toEqual(["ready-to-merge"]);
});

it("keeps pauses and switches apart", async () => {
	const world = setup([works]);
	const { github } = world;
	github.addIssue(7, ticket);
	const at = new Date().toISOString();
	const problem = { breaker: "outages", at, ticket: 7, detail: "It broke" };
	github.record("operations.json", {
		version: 1,
		problems: [],
		pauses: [
			{
				id: "p1",
				breaker: "outages",
				operations: ["implementation", "review"],
				at,
				problems: [problem],
			},
		],
	});
	turn(world, coding, "false");
	await world.tell("schedule");
	await world.run(world.authorize());
	await world.settle();
	turn(world, coding, "true");
	await catchUp(world);
	expect(world.given).toEqual([]);
	expect(github.recorded("operations.json").pauses[0].resumed).toBeUndefined();

	turn(world, coding, "false");
	const [notice] = [...github.issues.values()].filter(({ title }) =>
		title.startsWith("The factory paused"),
	);
	const number = notice?.number ?? 0;
	github.close(number, "owner");
	await world.tell("issues", {
		action: "closed",
		issue: github.issues.get(number),
	});
	await world.settle();
	expect(github.recorded("operations.json").pauses[0].resumed).toBeDefined();
	expect(github.variables.get(coding)?.value).toBe("false");
	expect(world.given).toEqual([]);
	expect(held(world)).toHaveLength(1);

	turn(world, coding, "true");
	await catchUp(world, "needs-rework");
	expect(world.labels()).toEqual(["in-review"]);
});

it("starts neither agent when its switch is turned off at the last moment", async () => {
	const world = setup([works, reviewed(), reviewed()], { autonomyLevel: 3 });
	const { github } = world;
	github.addIssue(7, ticket);
	await world.run(world.authorize());
	await world.run(world.nextWork());
	for (const [name, task, state] of [
		[coding, "implement", "ready-for-agent"],
		[reviewing, "review", "in-review"],
	] as const) {
		const isQuestion = ({ path }: GitHubRequest) =>
			path.endsWith(`/actions/variables/${name}`);
		let questions = 0;
		let claimed = false;
		const probe = (request: GitHubRequest) => {
			if (isQuestion(request) && ++questions === 2) {
				claimed = github
					.recorded("ledger.json")
					.ledger.runs.some((run: { settled?: object }) => !run.settled);
				turn(world, name, "false");
			}
			github.failures.push(probe);
			return undefined;
		};
		github.failures.push(probe);
		const work = world.nextWork();
		expect(await work.decide()).toContain(`${name} is "false"`);
		github.failures.splice(0);
		expect(claimed).toBe(true);
		expect(work.outputs().request).toBeUndefined();
		expect(world.labels()).toEqual([state]);
		expect(audit(world)).toContainEqual(
			expect.objectContaining({
				type: "run-ended",
				usage: expect.objectContaining({ aiCost: 0 }),
				heldBy: expect.objectContaining({ switch: name, value: "false" }),
			}),
		);
		await world.tell("schedule");
		expect(held(world).at(-1)).toMatchObject({ task });

		turn(world, name, "true");
		await world.tell("workflow_dispatch");
		await world.run(world.nextWork());
	}
	expect(world.labels()).toEqual(["ready-to-merge"]);
	// Nothing of this counts as an attempt or an outage.
	expect(github.recorded("operations.json")?.pauses ?? []).toEqual([]);
});
