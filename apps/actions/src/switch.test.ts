import { expect, it, vi } from "vitest";
import type { GitHubRequest } from "../../../adapters/github/src/http.js";
import {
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
	github.variables.set(name, value);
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

	github.variables.set(name, "true");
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
	github.refuse("GET", "/actions/variables", () => ({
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
	world.github.organizationVariables.set(name, "false");
	world.github.variables.set("SOMETHING_ELSE", "false");
	await world.run(world.authorize());
	await world.settle("needs-rework");
	expect(world.labels()).toEqual(["in-review"]);
});

it("finds the switch on a later page of many variables", async () => {
	const world = setup();
	for (let i = 0; i < 70; i++) world.github.variables.set(`A_${i}`, "x");
	world.github.variables.set(name, "false");
	expect(String(await world.tell("schedule"))).toContain("is turned off");
});

it("does not publish what an agent made after the factory was turned off", async () => {
	const world = setup([works, works]);
	const { github } = world;
	const work = await claimed(world);
	await work.agent();
	github.variables.set(name, "false");
	const before = visible(world).length;
	expect(await work.publish()).toContain("The factory is turned off");
	expect(visible(world)).toHaveLength(before);
	expect(github.branch("factory/ticket-7")).toBeUndefined();
	expect(costOf(world)).toEqual([0.1]);
	// GitHub lets a person run the job again, which must not pay twice.
	await work.publish();
	expect(costOf(world)).toEqual([0.1]);
	expect(visible(world)).toHaveLength(before);

	github.variables.set(name, "true");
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
		github.variables.set(name, "false");
		await work.publish();
		github.variables.set(name, "true");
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
	github.variables.set(name, "false");
	const before = visible(world).length;
	expect(await reviews.publish()).toContain("The factory is turned off");
	expect(visible(world)).toHaveLength(before);
	expect(costOf(world)).toEqual([0.1, 0.1, 0.1]);

	github.variables.set(name, "true");
	await world.tell("workflow_dispatch");
	await world.settle();
	expect(world.labels()).toEqual(["ready-to-merge"]);
	expect(costOf(world)).toEqual([0.1, 0.1, 0.1, 0.1, 0.1]);
});

it("verifies a merge that people made while it was off", async () => {
	const world = await published([reviewed(), reviewed()]);
	const { github } = world;
	await world.settle();
	github.variables.set(name, "false");
	world.merge();
	await world.tell("pull_request_target", {
		pull_request: { head: { ref: "factory/ticket-7" } },
	});
	expect(github.issues.get(7)?.state).toBe("open");
	github.variables.set(name, "true");
	await world.tell("workflow_dispatch");
	await world.settle();
	expect(github.issues.get(7)?.state).toBe("closed");
});

const isQuestion = ({ path }: GitHubRequest) =>
	path.startsWith("/repos/acme/shop/actions/variables");
/** Turned off at any moment of a job, it stops there and can go on later. */
it("lets nothing through from the moment it is turned off", async () => {
	for (const stage of ["decide", "publish"] as const)
		for (let moment = 1; ; moment++) {
			const world = setup([works, works]);
			const { github } = world;
			github.addIssue(7, ticket);
			await world.run(world.authorize());
			await world.run(world.nextWork());
			const work = world.nextWork();
			if (stage === "publish") {
				await work.decide();
				await work.agent();
			}
			let writes: number | undefined;
			before(world, moment, isQuestion, () => {
				github.variables.set(name, "false");
				writes = visible(world).length;
			});
			const note = await work[stage]();
			github.failures.splice(0);
			if (writes === undefined) {
				// Every question of the job had its turn.
				expect(moment).toBeGreaterThan(5);
				break;
			}
			expect(note).toContain("The factory is turned off");
			expect(visible(world)).toHaveLength(writes);
			if (stage === "decide") expect(work.outputs().request).toBeUndefined();

			github.variables.set(name, "true");
			// A commit without its pull request needs the same job once more.
			if (github.branch("factory/ticket-7") && !github.pulls.size)
				await work.publish();
			await catchUp(world);
			expect([stage, moment, world.labels()]).toEqual([
				stage,
				moment,
				["in-review"],
			]);
			expect(github.pulls.size).toBe(1);
			const costs = costOf(world);
			expect(costs).not.toContain("unknown");
			expect(costs.filter(Boolean)).toHaveLength(world.given.length);
		}
}, 240_000);

it("gives agents no way to read a switch", async () => {
	const world = setup([works]);
	const work = await claimed(world);
	const { length } = world.github.requests;
	world.github.variables.set(name, "false");
	expect(await work.agent()).toContain("succeeded");
	expect(world.github.requests).toHaveLength(length);
	expect(JSON.stringify(work.request())).not.toContain(name);
});
