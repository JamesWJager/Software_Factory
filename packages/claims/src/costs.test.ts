import { expect, it } from "vitest";
import {
	a,
	b,
	claim,
	ready,
	setup,
	usage,
	type World,
} from "../../../tests/support/claims-world.js";

const limited = "{autonomyLevel: 3, budgets: {maxCostPerTicket: 5}}";
const spent = (aiCost: number) => ({
	usage: { ...usage, aiCost },
	estimated: true as const,
});
const costs = ({ github }: World, number: number) =>
	(github.comments.get(number) ?? [])
		.map(({ body }) => body)
		.filter((body) => body?.startsWith("<!-- factory:cost -->"));
const writes = ({ github }: World) =>
	github.requests.filter(
		({ method, path }) => method !== "GET" && path.includes("/comments"),
	).length;
/** A ticket whose change was published for so much. */
async function published(world: World, aiCost: number) {
	const factory = await ready(world);
	await claim(factory);
	const result = { type: "published", pullRequest: 9, head: a } as const;
	const ended = { ticket: 7, runId: "run-1", ...spent(aiCost), result };
	return { factory, ended, answer: await factory.finish(ended) };
}
const claimReviews = (factory: ReturnType<World["start"]>, ...runs: string[]) =>
	factory.claimReviews({
		ticket: 7,
		head: a,
		runs: runs.map((runId) => ({ runId, agent: runId })),
	});
const endReview = (
	factory: ReturnType<World["start"]>,
	runId: string,
	aiCost: number,
) =>
	factory.finishReview({
		ticket: 7,
		runId,
		...spent(aiCost),
		outcome: "succeeded",
		result: { summary: "Fine", findings: [] },
	});

it("keeps the cost up to date in one comment on the ticket and one on its pull request", async () => {
	const world = setup(limited);
	const { factory } = await published(world, 0.64);
	for (const number of [7, 9])
		expect(costs(world, number)).toEqual([
			expect.stringContaining(
				"ticket 7 has cost about $0.64 so far.** The limit is $5.00.",
			),
		]);
	await claimReviews(factory, "first", "second");
	await endReview(factory, "first", 0.5);
	await endReview(factory, "second", 0.35);
	for (const number of [7, 9])
		expect(costs(world, number)).toEqual([
			expect.stringContaining("about $1.49 so far."),
		]);
});

it("writes nothing when the same result arrives again", async () => {
	const world = setup(limited);
	const { factory, ended } = await published(world, 0.64);
	const before = writes(world);
	await factory.finish(ended);
	await world.start().recover();
	expect(writes(world)).toBe(before);
});

it("says nothing about a run that used nothing", async () => {
	const world = setup(limited);
	await published(world, 0);
	expect([...costs(world, 7), ...costs(world, 9)]).toEqual([]);
});

it("says what is set aside for a run that never reported", async () => {
	const world = setup(limited);
	await claim(await ready(world));
	world.later(7);
	await world.start().recover();
	expect(costs(world, 7)).toEqual([
		expect.stringContaining("$5.00 is set aside, because 1 run did not say"),
	]);
});

it("shows no costs when the project turned that off", async () => {
	const off = limited.replace("{", "{showCosts: false, ");
	const world = setup(off);
	const { factory } = await published(world, 0.64);
	expect([...costs(world, 7), ...costs(world, 9)]).toEqual([]);
	// The factory counts all the same, and can show it later.
	expect((await factory.read(7)).usage.aiCost).toBe(0.64);
	const again = world.start(limited);
	await claimReviews(again, "first");
	await endReview(again, "first", 0.5);
	expect(costs(world, 7)).toEqual([expect.stringContaining("$1.14")]);
});

it("goes on with the ticket when GitHub does not take the cost, and tries again", async () => {
	const world = setup(limited);
	const { github } = world;
	const refuse = () =>
		github.failures.push(({ method, path }) =>
			method === "POST" && path.endsWith("/9/comments")
				? { status: 403, headers: {}, body: { message: "No" } }
				: undefined,
		);
	world.pulls.set(9, { head: a, open: true });
	for (let count = 0; count < 400; count++) refuse();
	const { answer } = await published(world, 0.64);
	expect(answer).toMatchObject({ kind: "applied" });
	expect(world.tasks().at(-1)).toEqual([7, "review"]);
	expect(costs(world, 9)).toEqual([]);
	// The hourly pass is where somebody can see that.
	expect((await world.start().recover()).failures).toEqual([
		{ ticket: 7, message: expect.stringContaining("403") },
	]);

	github.failures.length = 0;
	expect((await world.start().recover()).failures).toEqual([]);
	expect(costs(world, 9)).toEqual([expect.stringContaining("$0.64")]);
	// Nothing was started a second time for it.
	expect(world.tasks()).toEqual([]);
});

it("shows the latest cost when two processes show one at once", async () => {
	const world = setup(limited);
	const { factory } = await published(world, 0.64);
	await claimReviews(factory, "first", "second", "third");
	await Promise.all(
		["first", "second", "third"].map((runId) =>
			endReview(world.start(), runId, 0.1),
		),
	);
	for (const number of [7, 9])
		expect(costs(world, number)).toEqual([expect.stringContaining("$0.94")]);
});

it("puts an older amount right that arrived last", async () => {
	const world = setup(limited);
	const { github } = world;
	world.pulls.set(9, { head: a, open: true });
	const { factory } = await published(world, 1);
	await claimReviews(factory, "first", "second");
	const own = github.comments
		.get(7)
		?.find(({ body }) => body?.includes("factory:cost"));
	const path = `/issues/comments/${own?.id}`;
	github.beforeNext("PATCH", path, async () => {
		await endReview(world.start(), "second", 0.5);
		let seen = 0;
		// GitHub takes the older amount, and then refuses its correction.
		for (let count = 0; count < 200; count++)
			github.failures.push((request) =>
				request.method === "PATCH" &&
				request.path.endsWith(path) &&
				++seen === 2
					? { status: 403, headers: {}, body: { message: "Too fast" } }
					: undefined,
			);
	});
	await endReview(world.start(), "first", 0.1);
	expect(costs(world, 7)).toEqual([expect.stringContaining("$1.10")]);
	github.failures.length = 0;
	await world.start().recover();
	expect(costs(world, 7)).toEqual([expect.stringContaining("$1.60")]);
});

it("keeps a cost on the list that came up while another was shown", async () => {
	const world = setup(limited);
	const { github } = world;
	world.pulls.set(9, { head: a, open: true });
	const { factory } = await published(world, 1);
	await claimReviews(factory, "first", "second");
	const last = github.comments
		.get(9)
		?.find(({ body }) => body?.includes("factory:cost"));
	// The first has shown its amount and is about to write that down.
	github.beforeNext("PATCH", `/issues/comments/${last?.id}`, async () => {
		github.beforeNext("POST", "/git/trees", async () => {
			let isOver = false;
			for (let count = 0; count < 200; count++)
				github.failures.push(({ method }) =>
					method === "PATCH" && !isOver
						? { status: 403, headers: {}, body: { message: "Too fast" } }
						: undefined,
				);
			await endReview(world.start(), "second", 0.5);
			isOver = true;
		});
	});
	await endReview(world.start(), "first", 0.1);
	expect(costs(world, 7)).toEqual([expect.stringContaining("$1.10")]);
	await world.start().recover();
	expect(costs(world, 7)).toEqual([expect.stringContaining("$1.60")]);
});

it("puts an older amount right that arrived while another run wrote its end down", async () => {
	const world = setup(limited);
	const { github } = world;
	world.pulls.set(9, { head: a, open: true });
	const { factory } = await published(world, 1);
	await claimReviews(factory, "first", "second");
	const shown = github.comments
		.get(9)
		?.find(({ body }) => body?.includes("factory:cost"));
	const path = `/issues/comments/${shown?.id}`;
	const isShown = Promise.withResolvers<void>();
	const isRefused = Promise.withResolvers<void>();
	let second: Promise<void> | undefined;
	github.beforeNext("PATCH", path, async () => {
		github.beforeNext("PATCH", path, async () => {
			github.beforeNext("POST", "/git/trees", async () => {
				isShown.resolve();
				await isRefused.promise;
			});
		});
		second = endReview(world.start(), "second", 0.5);
		await isShown.promise;
		let seen = 0;
		for (let count = 0; count < 200; count++)
			github.failures.push((request) =>
				request.method === "PATCH" &&
				request.path.endsWith(path) &&
				++seen === 2
					? { status: 403, headers: {}, body: { message: "Too fast" } }
					: undefined,
			);
	});
	await endReview(world.start(), "first", 0.1);
	isRefused.resolve();
	await second;
	expect(costs(world, 9)).toEqual([expect.stringContaining("$1.10")]);
	github.failures.length = 0;
	await world.start().recover();
	expect(costs(world, 9)).toEqual([expect.stringContaining("$1.60")]);
});

it("ends a review even if nobody can note that its cost was shown", async () => {
	const world = setup(limited);
	const { github } = world;
	world.pulls.set(9, { head: a, open: true });
	const { factory } = await published(world, 1);
	await claimReviews(factory, "first");
	let seen = 0;
	for (let count = 0; count < 200; count++)
		github.failures.push(({ method, path }) =>
			method === "POST" && path.endsWith("/git/trees") && ++seen === 2
				? { status: 502, headers: {}, body: { message: "Bad Gateway" } }
				: undefined,
		);
	await endReview(factory, "first", 0.1);
	expect(seen).toBe(2);
	github.failures.length = 0;
	expect((await factory.read(7)).reviews[0]?.result?.summary).toBe("Fine");
	expect((await world.start().recover()).failures).toEqual([]);
	expect(github.recorded("tickets/7.json").pending).toEqual([]);
});

it("shows the cost on a pull request that a run reports too late", async () => {
	const world = setup(limited);
	const factory = await ready(world);
	await claim(factory);
	world.later(7);
	await world.start().recover();
	const result = { type: "published", pullRequest: 9, head: a } as const;
	await factory.finish({ ticket: 7, runId: "run-1", ...spent(0.5), result });
	for (const number of [7, 9])
		expect(costs(world, number)).toEqual([
			expect.stringContaining(
				"$5.00 is set aside, because 1 run did not say in time what it used.",
			),
		]);
});

it("counts what came before when a merged change needs another pull request", async () => {
	const world = setup(limited);
	const { factory } = await published(world, 0.64);
	await factory.record(7, {
		id: "merge",
		type: "merged",
		pullRequest: 9,
		head: a,
		mergeCommit: b,
	});
	await factory.record(7, {
		id: "failed",
		type: "verified",
		mergeCommit: b,
		passed: false,
	});
	world.github.label(7, "ready-for-agent", "owner");
	await world.start().recover();
	const { contentDigest } = await factory.read(7);
	const event = {
		type: "triaged",
		outcome: "ready",
		authorizedBy: "owner",
	} as const;
	const decision = { kind: "decided", event } as const;
	await factory.triage({ ticket: 7, id: "again", contentDigest, decision });
	expect(await claim(factory, "run-2")).toMatchObject({ claimed: true });
	const result = { type: "published", pullRequest: 10, head: b } as const;
	await factory.finish({ ticket: 7, runId: "run-2", ...spent(1), result });
	expect(costs(world, 7)).toEqual([expect.stringContaining("$1.64")]);
	expect(costs(world, 10)).toEqual([expect.stringContaining("$1.64")]);
	// The first one is history, and keeps what was true then.
	expect(costs(world, 9)).toEqual([expect.stringContaining("$0.64")]);
});
