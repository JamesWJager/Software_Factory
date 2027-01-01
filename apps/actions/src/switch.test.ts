import { rmSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import type { GitHubRequest } from "../../../adapters/github/src/http.js";
import { proposed } from "../../../tests/support/clearance-world.js";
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

const name = "FACTORY_ENABLED";
type World = ReturnType<typeof setup>;

/** What people would see on GitHub. The factory's own records are not there. */
const isVisible = ({ method, path, body }: GitHubRequest) =>
	method !== "GET" &&
	!path.includes("/git/") &&
	!JSON.stringify(body ?? {}).includes('"refs/factory/state"');
const visible = ({ github }: World) => github.requests.filter(isVisible);
/** What an owner does after turning the factory on again. */
const catchUp = async (world: World) => {
	await world.tell("workflow_dispatch");
	return world.settle("needs-rework");
};
const costOf = ({ github }: World, number = 7) =>
	github
		.recorded("ledger.json")
		.ledger.runs.filter((run: { ticket: number }) => run.ticket === number)
		.map((run: { settled?: { usage: { aiCost: number } | "unknown" } }) =>
			run.settled?.usage === "unknown" ? "unknown" : run.settled?.usage.aiCost,
		);
/** A ticket whose agent is about to start. */
async function claimed(world: World) {
	world.github.addIssue(7, ticket);
	await world.run(world.authorize());
	await world.run(world.nextWork());
	const work = world.nextWork();
	await work.decide();
	return work;
}

/** Lets something happen right before the request with this number. */
function before(
	{ github }: World,
	count: number,
	matches: (request: GitHubRequest) => boolean,
	action: () => void,
) {
	let seen = 0;
	const probe = (request: GitHubRequest) => {
		if (matches(request) && ++seen === count) action();
		else github.failures.push(probe);
		return undefined;
	};
	github.failures.push(probe);
}

it.each([
	["false", 'FACTORY_ENABLED is "false"', true],
	["flase", 'FACTORY_ENABLED is "flase"', false],
	["TRUE", 'FACTORY_ENABLED is "TRUE"', false],
	["", 'FACTORY_ENABLED is ""', false],
])("starts nothing while the switch says %j", async (value, why, isDeliberate) => {
	const world = setup([works]);
	const { github } = world;
	github.addIssue(7, ticket);
	github.variables.put(name, value);
	// Somebody approves a ticket, and the hour is over.
	for (const start of [
		() => world.run(world.authorize()),
		() => world.tell("schedule"),
	]) {
		const ended = start();
		// A person who turned it off gets no failed job for that.
		if (isDeliberate) expect(String(await ended)).toContain(why);
		else await expect(ended).rejects.toThrow(why);
	}
	expect(github.writes).toEqual([]);

	github.variables.put(name, "true");
	await catchUp(world);
	expect(world.labels()).toEqual(["in-review"]);
});

it.each([
	["does not answer", 502, "Bad Gateway"],
	["refuses it", 403, "Resource not accessible by integration"],
	["claims that there is no list", 404, "Not Found"],
])("starts nothing when GitHub %s", async (_, status, message) => {
	const world = setup([works]);
	const { github } = world;
	github.addIssue(7, ticket);
	for (const path of ["", `/${name}`])
		github.refuse("GET", `/actions/variables${path}`, () => ({
			status,
			headers: {},
			body: { message },
		}));
	await expect(world.run(world.authorize())).rejects.toThrow(
		RegExp(`cannot read the switch FACTORY_ENABLED.*${message}`),
	);
	expect(github.writes).toEqual([]);
});

it("works as before without the switch, whatever the organization says", async () => {
	const world = setup([works]);
	world.github.addIssue(7, ticket);
	world.github.organizationVariables.put(name, "false");
	world.github.variables.put("SOMETHING_ELSE", "false");
	await world.run(world.authorize());
	await world.settle("needs-rework");
	expect(world.labels()).toEqual(["in-review"]);
});

it("does not publish what an agent made after the factory was turned off", async () => {
	const world = setup([works, works]);
	const { github } = world;
	const work = await claimed(world);
	await work.agent();
	github.variables.put(name, "false");
	const before = visible(world).length;
	expect(await work.publish()).toContain("The factory is turned off");
	expect(visible(world)).toHaveLength(before);
	expect(github.branch("factory/ticket-7")).toBeUndefined();
	expect(costOf(world)).toEqual([0.1]);
	// GitHub lets a person run the job again, which must not pay twice.
	await work.publish();
	expect(costOf(world)).toEqual([0.1]);
	expect(visible(world)).toHaveLength(before);

	github.variables.put(name, "true");
	await catchUp(world);
	expect(github.pulls.size).toBe(1);
	expect(world.labels()).toEqual(["in-review"]);
	expect(costOf(world)).toEqual([0.1, 0.1]);
	expect(github.recorded("audit/7.json").entries).toContainEqual(
		expect.objectContaining({
			type: "run-ended",
			outcome: "succeeded",
			detail: expect.stringContaining("Its result was not published"),
		}),
	);
});

it("shows the rest of a cost later when it was turned off in between", async () => {
	const world = setup([works], { autonomyLevel: 3 });
	const { github } = world;
	const costs = (number: number) =>
		github.comments
			.get(number)
			?.filter(({ body }) => body?.startsWith("<!-- factory:cost -->")) ?? [];
	const work = await claimed(world);
	await work.agent();
	github.beforeNext("POST", "/issues/7/comments", async () => {
		github.variables.put(name, "false");
	});
	await work.publish();
	const [pull = 0] = github.pulls.keys();
	expect([costs(7).length, costs(pull).length]).toEqual([1, 0]);
	const started = github.dispatches.length;

	github.variables.put(name, "true");
	// The start of the review is done already, so it is not repeated at once.
	expect(github.recorded("tickets/7.json").pending).toEqual([
		expect.objectContaining({ operation: { type: "show-cost" } }),
	]);
	await world.tell("workflow_dispatch");
	expect([costs(7).length, costs(pull).length]).toEqual([1, 1]);
	expect(started).toBe(1);
});

it("counts neither an outage nor an attempt when it was turned off", async () => {
	const world = setup([works, works, works, works]);
	const { github } = world;
	github.addIssue(7, ticket);
	await world.run(world.authorize());
	await world.run(world.nextWork());
	for (let round = 0; round < 3; round++) {
		const work = world.nextWork();
		await work.decide();
		await work.agent();
		github.variables.put(name, "false");
		await work.publish();
		github.variables.put(name, "true");
		await world.tell("workflow_dispatch");
	}
	await world.settle("needs-rework");
	expect(world.labels()).toEqual(["in-review"]);
	expect(github.recorded("operations.json")?.pauses ?? []).toEqual([]);
});

it("discards reviews that end after it was turned off, and repeats them", async () => {
	const world = await published([
		reviewed(),
		reviewed(),
		reviewed(),
		reviewed(),
	]);
	const { github } = world;
	const reviews = world.nextWork();
	await reviews.decide();
	await reviews.agent();
	github.variables.put(name, "false");
	const before = visible(world).length;
	expect(await reviews.publish()).toContain("The factory is turned off");
	expect(visible(world)).toHaveLength(before);
	expect(costOf(world)).toEqual([0.1, 0.1, 0.1]);

	github.variables.put(name, "true");
	await world.tell("workflow_dispatch");
	await world.settle();
	expect(world.labels()).toEqual(["ready-to-merge"]);
	expect(costOf(world)).toEqual([0.1, 0.1, 0.1, 0.1, 0.1]);
});

it("verifies a merge that people made while it was off", async () => {
	const world = await published([reviewed(), reviewed()]);
	const { github } = world;
	await world.settle();
	github.variables.put(name, "false");
	world.merge();
	await world.tell("pull_request_target", {
		pull_request: { head: { ref: "factory/ticket-7" } },
	});
	expect(github.issues.get(7)?.state).toBe("open");
	github.variables.put(name, "true");
	await world.tell("workflow_dispatch");
	await world.settle();
	expect(github.issues.get(7)?.state).toBe("closed");
});

/** A moment at which a job asks for the switch. */
const isQuestion = ({ path }: GitHubRequest) =>
	path === `/repos/acme/shop/actions/variables/${name}`;
/**
 * Does one job again and again, and turns the factory off at a later question
 * each time, until no question is left.
 */
async function atEveryMoment<T extends World>(
	prepare: () => Promise<{ world: T; job: () => Promise<unknown> }>,
	then: (world: T, moment: number) => Promise<void>,
) {
	for (let moment = 1; ; moment++) {
		const { world, job } = await prepare();
		const { github } = world;
		let seen: number | undefined;
		before(world, moment, isQuestion, () => {
			github.variables.put(name, "false");
			seen = visible(world).length;
		});
		const note = await job();
		github.failures.splice(0);
		if (seen === undefined) return moment - 1;
		expect(note).toContain("The factory is turned off");
		expect(visible(world)).toHaveLength(seen);
		github.variables.put(name, "true");
		await then(world, moment);
	}
}

it("claims nothing from the moment it is turned off", async () => {
	let work: Awaited<ReturnType<World["nextWork"]>>;
	const moments = await atEveryMoment(
		async () => {
			const world = setup([works]);
			world.github.addIssue(7, ticket);
			await world.run(world.authorize());
			await world.run(world.nextWork());
			work = world.nextWork();
			return { world, job: work.decide };
		},
		async (world) => {
			expect(work.outputs().request).toBeUndefined();
			await catchUp(world);
			expect(world.labels()).toEqual(["in-review"]);
			expect(costOf(world).filter(Boolean)).toEqual([0.1]);
		},
	);
	expect(moments).toBeGreaterThan(5);
}, 120_000);

it("publishes nothing from the moment it is turned off, and finishes it later", async () => {
	const moments = await atEveryMoment(
		async () => {
			const world = setup([works, works]);
			const work = await claimed(world);
			await work.agent();
			return { world, job: work.publish };
		},
		async (world) => {
			await catchUp(world);
			expect(world.labels()).toEqual(["in-review"]);
			expect(world.github.pulls.size).toBe(1);
			// Each run that an agent made is paid for once.
			expect(costOf(world)).toEqual(world.given.map(() => 0.1));
		},
	);
	expect(moments).toBeGreaterThan(5);
}, 120_000);

it("hands over no work when it is turned off during another step", async () => {
	const world = await published([reviewed(), reviewed()], {
		autonomyLevel: 3,
		pullRequests: { requireUpToDate: true },
	});
	const { github } = world;
	await world.settle();
	github.addIssue(8, { ...ticket, body: `${ticket.body} again` });
	await world.run(world.authorize(8));
	await world.run(world.nextWork());
	// Somebody else's work lands, so the first change is behind.
	const main = github.branch("main") ?? "";
	const files = new Map(github.trees.get(github.commits.get(main)?.tree ?? ""));
	files.set("other.ts", { mode: "100644", sha: github.addBlob("1") });
	const { sha } = github.addCommit(github.addTree(files), [main], "Other");
	github.refs.set("refs/heads/main", sha);

	// The factory claims one ticket, and then looks whether another is behind.
	before(
		world,
		1,
		({ path }) => path.includes("/compare/"),
		() => github.variables.put(name, "false"),
	);
	const work = world.nextWork();
	expect(await work.decide()).toContain("The factory is turned off");
	expect(work.outputs().request).toBeUndefined();
	expect(costOf(world, 8)).toEqual([0]);
	github.variables.put(name, "true");
	await world.tell("workflow_dispatch");
	expect(world.labels(8)).toEqual(["ready-for-agent"]);
	expect(github.dispatches).toContainEqual(
		expect.objectContaining({ client_payload: { ticket: 8 } }),
	);
});

it("does not take cancelled agents for outages", async () => {
	const world = setup([works], { breakers: { outages: 2 } });
	const { github } = world;
	github.addIssue(7, ticket);
	await world.run(world.authorize());
	await world.run(world.nextWork());
	for (let round = 0; round < 3; round++) {
		const work = world.nextWork();
		await work.decide();
		github.variables.put(name, "false");
		await work.publish();
		github.variables.put(name, "true");
		await world.tell("workflow_dispatch");
	}
	await world.settle("needs-rework");
	expect(world.labels()).toEqual(["in-review"]);
	expect(github.recorded("operations.json")?.pauses ?? []).toEqual([]);
});

it("reports a cost that it could not save, although it is turned off", async () => {
	const world = setup([works]);
	const { github } = world;
	const work = await claimed(world);
	await work.agent();
	github.variables.put(name, "false");
	github.refuse("POST", "/git/trees", () => ({
		status: 502,
		headers: {},
		body: { message: "Bad Gateway" },
	}));
	await expect(work.publish()).rejects.toThrow(
		/Bad Gateway[\s\S]*The factory is turned off/,
	);
});

it("keeps paid work when GitHub fails for a moment, for the same job again", async () => {
	const world = setup([works]);
	const { github } = world;
	const work = await claimed(world);
	await work.agent();
	before(world, 1, isQuestion, () =>
		github.failures.push(() => ({
			status: 403,
			headers: {},
			body: { message: "Resource not accessible by integration" },
		})),
	);
	await expect(work.publish()).rejects.toThrow("cannot read the switch");
	expect(github.pulls.size).toBe(0);
	await work.publish();
	expect(github.pulls.size).toBe(1);
	expect(costOf(world)).toEqual([0.1]);
});

it("lets reviewers reject work whose publication was cut off", async () => {
	const world = setup(
		[works, reviewed(finding), reviewed(), works, reviewed(), reviewed()],
		{ autonomyLevel: 3 },
	);
	const { github } = world;
	const work = await claimed(world);
	await work.agent();
	github.breakNext("POST", "/pulls");
	await expect(work.publish()).rejects.toThrow("Cannot reach GitHub");
	// The job runs again, but the result of the agent is gone by then.
	rmSync(join(work.machine, "results"), { recursive: true });
	github.variables.put(name, "false");
	await work.publish();
	github.variables.put(name, "true");
	await world.tell("workflow_dispatch");
	expect(github.pulls.size).toBe(1);
	await world.settle("needs-rework");
	expect(world.labels()).toEqual(["needs-rework"]);
});

it("starts held work once, however often somebody starts the factory", async () => {
	const world = setup([works]);
	const { github } = world;
	github.addIssue(7, ticket);
	await world.run(world.authorize());
	github.variables.put(name, "false");
	// This start gets lost, because the factory is off.
	await world.run(world.nextWork());
	await world.tell("schedule");
	expect(github.dispatches).toEqual([]);
	github.variables.put(name, "true");
	for (const start of ["workflow_dispatch", "schedule", "workflow_dispatch"])
		await world.tell(start);
	expect(github.dispatches).toHaveLength(1);
});

it("lets no pull request of a person through while it is turned off", async () => {
	const world = await proposed();
	const { github } = world;
	github.variables.put(name, "false");
	const before = visible(world).length;
	expect(String(await world.label("owner"))).toContain("is turned off");
	expect(visible(world)).toHaveLength(before);
	expect(world.gate()).toBeUndefined();

	// The next label counts again.
	github.variables.put(name, "true");
	await world.label("owner");
	expect(world.gate()).toMatchObject({ conclusion: "success" });

	// Nor does it take one back. People have to look before they merge.
	github.variables.put(name, "false");
	await world.labeling("owner", { action: "unlabeled" }).decide();
	expect(world.gate()).toMatchObject({ conclusion: "success" });
	github.variables.put(name, "true");
	await world.tell("workflow_dispatch");
	expect(world.gate()).toMatchObject({ conclusion: "failure" });
});

it("gives agents no way to read a switch", async () => {
	const world = setup([works]);
	const work = await claimed(world);
	const { length } = world.github.requests;
	world.github.variables.put(name, "false");
	expect(await work.agent()).toContain("succeeded");
	expect(world.github.requests).toHaveLength(length);
});
