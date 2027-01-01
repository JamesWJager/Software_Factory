import { expect, it, vi } from "vitest";
import type { GitHubRequest } from "../../../adapters/github/src/http.js";
import {
	before,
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
	// The factory compares times, and a test does many things within one.
	for (const now = Date.now(); Date.now() === now; );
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
			/This ticket waits\. .*IMPLEMENTATION_ENABLED is "false".*needs no new approval/,
		),
	]);
	expect(held(world)).toEqual([
		{
			type: "held-back",
			at: expect.any(String),
			operation: "implement",
			heldBy: {
				switch: "IMPLEMENTATION_ENABLED",
				value: "false",
				changedAt: github.variables.get(coding)?.updated_at,
			},
		},
	]);

	turn(world, coding, "true");
	expect(world.records(7)).toHaveProperty("held");
	await catchUp(world, "needs-rework");
	expect(world.labels()).toEqual(["in-review"]);
	expect(github.pulls.size).toBe(1);
	// An older version of the factory would refuse a record with more in it.
	expect(world.records(7)).not.toHaveProperty("held");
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
		{ operation: "review", revision: world.head(), heldBy: { value: "false" } },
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
	expect(said).toContain("does not open one later");
	expect(held(world)).toMatchObject([
		{
			operation: "open-corrective-ticket",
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
		{ operation: "rework", heldBy: { switch: coding } },
	]);

	// The agent finishes its correction although code is turned off meanwhile.
	turn(world, coding, "true");
	await world.tell("workflow_dispatch");
	const rework = world.nextWork();
	await rework.decide();
	await rework.agent();
	turn(world, coding, "false");
	const first = world.head();
	await rework.publish();
	expect(world.head()).not.toBe(first);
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

it.each([
	[coding, "implement", "ready-for-agent"],
	[reviewing, "review", "in-review"],
])("starts no agent when %s is turned off at the last moment", async (name, operation, state) => {
	const world =
		name === coding
			? setup([works, reviewed(), reviewed()], { autonomyLevel: 3 })
			: await published([reviewed(), reviewed()]);
	const { github } = world;
	if (name === coding) {
		github.addIssue(7, ticket);
		await world.run(world.authorize());
		await world.run(world.nextWork());
	}
	before(
		world,
		1,
		({ path }) =>
			path.endsWith(`/actions/variables/${name}`) &&
			github
				.recorded("ledger.json")
				?.ledger.runs.some((run: { settled?: object }) => !run.settled),
		() => turn(world, name, "false"),
	);
	const work = world.nextWork();
	expect(await work.decide()).toContain(`${name} is "false"`);
	expect(work.outputs().request).toBeUndefined();
	expect(world.labels()).toEqual([state]);
	expect(audit(world)).toContainEqual(
		expect.objectContaining({
			type: "run-ended",
			usage: expect.objectContaining({ aiCost: 0 }),
			heldBy: expect.objectContaining({ switch: name, value: "false" }),
		}),
	);
	await world.settle();
	await world.tell("schedule");
	expect(held(world)).toMatchObject([{ operation }]);
	// Nothing of this counts as an outage.
	expect(github.recorded("operations.json")?.pauses ?? []).toEqual([]);

	turn(world, name, "true");
	await catchUp(world);
	expect(world.labels()).toEqual(["ready-to-merge"]);
});

it("still decides what needs no further review while reviews are off", async () => {
	const world = await published([reviewed(), reviewed()]);
	const { github, pull } = world;
	await world.settle();
	expect(world.labels()).toEqual(["ready-to-merge"]);
	turn(world, reviewing, "false");
	for (const [state, label] of [
		["CHANGES_REQUESTED", "needs-approval"],
		["APPROVED", "ready-to-merge"],
	] as const) {
		github.review(pull.number, state, world.head());
		await world.tell("issue_comment", {
			action: "created",
			issue: { number: pull.number, title: "x", body: "x", pull_request: {} },
		});
		await world.settle();
		expect(world.labels()).toEqual([label]);
	}
	expect(held(world)).toEqual([]);
});

it("returns a change that fails its checks while reviews are off", async () => {
	const world = await published([]);
	const { github } = world;
	turn(world, reviewing, "false");
	await world.settle();
	expect(held(world)).toHaveLength(1);
	// No event reports the result of the checks, so the hourly start finds it.
	github.checksOf = () => [{ name: "ci", conclusion: "failure" }] as [];
	turn(world, coding, "false");
	await world.tell("schedule");
	await world.settle();
	expect(world.labels()).toEqual(["needs-rework"]);

	// Somebody ran them again. Nothing is left to correct.
	github.checksOf = () => [{ name: "ci", conclusion: "success" }] as [];
	await world.tell("schedule");
	expect(world.labels()).toEqual(["in-review"]);
	expect(github.dispatches.length).toBeLessThan(2);
	expect(world.given).toHaveLength(1);
});

it("names the ticket that already tracks a repair, and opens no other", async () => {
	const world = await broken();
	const { github } = world;
	// The ticket is there, but the job stopped before it could say so.
	before(
		world,
		1,
		({ method, path }) =>
			method === "POST" && path.endsWith("/acme/shop/issues"),
		() => github.breakNext("POST", "/git/trees"),
	);
	await world.merge();
	await expect(world.settle()).rejects.toThrow("Cannot reach GitHub");
	turn(world, tickets, "false");
	await world.tell("schedule");
	expect(comments(world).join("\n")).toMatch(/Ticket \d+ tracks the repair/);
	expect(comments(world).join("\n")).not.toContain("opened no ticket");
	expect(held(world)).toEqual([]);
	expect(
		titles(world).filter((title) => title.startsWith("Repair")),
	).toHaveLength(1);
});

/** The project's checks end on the branch of the ticket. */
const checked = {
	workflow_run: { head_branch: "factory/ticket-7" },
	repository: { default_branch: "main" },
};

it("claims nothing for a held ticket that another job moved on meanwhile", async () => {
	const world = await published([works]);
	const { github } = world;
	github.addIssue(8, { ...ticket, body: `${ticket.body} again` });
	await world.tell("schedule");
	turn(world, reviewing, "false");
	await world.settle();
	// The hourly start has seen the held ticket and looks at the next one.
	github.beforeNext("GET", "/issues/8", async () => {
		github.checksOf = () => [{ name: "ci", conclusion: "failure" }] as [];
		await world.tell("workflow_run", checked);
	});
	await world.tell("schedule");
	expect(world.labels()).toEqual(["needs-rework"]);
	const rework = world.nextWork();
	await rework.decide();
	expect(rework.outputs().request).toBeDefined();
});

it.each([
	["switch", {}],
	["limit", { budgets: { maxWeeklyAiCost: 0.1 } }],
])("does not take a check that runs again for one that runs for days, with a %s in the way", async (by, settings) => {
	const world = await published([], { autonomyLevel: 3, ...settings });
	const { github } = world;
	const say = (check: object) => {
		github.checksOf = () => [{ name: "ci", ...check }] as [];
	};
	say({ status: "in_progress" });
	if (by === "switch") turn(world, reviewing, "false");
	await world.settle();
	say({ conclusion: "success" });
	await world.tell("workflow_run", checked);
	expect(github.said(7)).toHaveLength(1);
	vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 48 * 3_600_000 });
	try {
		say({ status: "in_progress" });
		await world.tell("schedule");
		await world.settle();
	} finally {
		vi.useRealTimers();
	}
	expect(world.labels()).toEqual(["in-review"]);
});

it("tells every failure of a merge, and opens no ticket for one that is over", async () => {
	const world = await broken();
	const { github } = world;
	turn(world, tickets, "false");
	await world.merge();
	await world.settle();
	const developed = {
		...checked,
		workflow_run: { head_branch: "main" },
	};
	const failure = { conclusion: "failure" };
	github.checksOf = () =>
		[
			{ name: "ci", ...failure },
			{ name: "e2e", ...failure },
		] as [];
	await world.tell("workflow_run", developed);
	const told = () =>
		comments(world).filter((text) => text.includes("opened no ticket"));
	expect(told()).toHaveLength(2);
	expect(told()[1]).toContain("e2e");
	expect(held(world)).toHaveLength(2);

	// The third failure is not even recorded, because the switch is hidden.
	github.checksOf = () =>
		[
			{ name: "ci", ...failure },
			{ name: "e2e", ...failure },
			{ name: "lint", ...failure },
		] as [];
	hide(world, tickets);
	await expect(world.tell("workflow_run", developed)).rejects.toThrow(
		"cannot read the switch",
	);
	github.checksOf = () =>
		[{ name: "ci" }, { name: "e2e" }, { name: "lint" }] as [];
	await world.tell("workflow_run", developed).catch(() => {});
	expect(world.labels()).toEqual(["completed"]);
	github.failures.splice(0);
	turn(world, tickets, "true");
	await world.tell("schedule");
	expect(titles(world).filter((t) => t.startsWith("Repair"))).toEqual([]);
});

it("records a hold once, also when two jobs find it at the same moment", async () => {
	const world = setup([works]);
	world.github.addIssue(7, ticket);
	await world.run(world.authorize());
	await world.run(world.nextWork());
	turn(world, coding, "false");
	const jobs = [world.nextWork(), world.workflow("schedule", {})];
	await Promise.all(jobs.map((job) => job.decide()));
	expect(held(world)).toHaveLength(1);
});

it("keeps a switch, a limit for the week and the shown cost apart", async () => {
	const world = await published([], {
		autonomyLevel: 3,
		budgets: { maxWeeklyAiCost: 0.1 },
	});
	const { github, pull } = world;
	const costs = (number: number) =>
		(github.comments.get(number) ?? []).filter(({ body }) =>
			body?.startsWith("<!-- factory:cost -->"),
		);
	turn(world, reviewing, "false");
	await world.settle();
	await world.tell("schedule");
	// The switch is what holds it now, whatever the limit would say.
	expect(github.said(7)).toEqual([expect.stringContaining(reviewing)]);
	expect(costs(7)).toMatchObject([
		{ body: expect.stringContaining("has cost") },
	]);
	expect(costs(pull.number)).toHaveLength(1);

	turn(world, reviewing, "true");
	await catchUp(world);
	expect(github.said(7)).toEqual([
		expect.stringContaining(reviewing),
		expect.stringContaining("limit of $0.10 for this week"),
	]);
	expect(world.labels()).toEqual(["in-review"]);
	expect(world.given).toHaveLength(1);
});

it("shows a cost while the ticket for a repair has to wait", async () => {
	const world = await broken();
	const { github } = world;
	await world.merge();
	// An earlier job could not show it, and the next one verifies the merge.
	github.comments.delete(7);
	const at = new Date().toISOString();
	const step = { id: "cost-x", operation: { type: "show-cost" }, at };
	github.record("tickets/7.json", { ...world.records(7), pending: [step] });
	hide(world, tickets);
	await expect(world.settle()).rejects.toThrow("cannot read the switch");
	const all = (github.comments.get(7) ?? []).map(({ body }) => body).join();
	expect(all).toContain("factory:cost");
});
