import { describe, expect, it } from "vitest";
import {
	a,
	b,
	c,
	claim,
	ready,
	setup,
	usage,
	type World,
} from "../../../tests/support/claims-world.js";
import { app } from "../../../tests/support/fake-github.js";

it("takes a ticket from triage to review", async () => {
	const world = setup();
	const factory = await ready(world);
	expect(world.labels()).toEqual(["ready-for-agent"]);
	expect(world.tasks()).toEqual([
		[7, "triage"],
		[7, "implement"],
	]);
	expect(await claim(factory)).toMatchObject({
		claimed: true,
		title: "Ticket 7",
		author: "reporter",
	});
	expect(world.labels()).toEqual(["in-progress"]);
	const result = { type: "published", pullRequest: 9, head: a } as const;
	await factory.finish({ ticket: 7, runId: "run-1", usage, result });
	expect(world.labels()).toEqual(["in-review"]);
	expect(world.tasks()).toEqual([[7, "review"]]);
});

it("gives a ticket to exactly one of many simultaneous runs", async () => {
	const world = setup();
	await ready(world);
	const results = await Promise.all(
		Array.from({ length: 8 }, (_, i) => claim(world.start(), `run-${i}`)),
	);
	expect(results.filter((result) => result.claimed)).toHaveLength(1);
	const winner = results.findIndex((result) => result.claimed);
	const { record, ledger } = await world.start().read(7);
	expect(record?.runId).toBe(`run-${winner}`);
	expect(ledger.runs.map((run) => run.runId)).toEqual([`run-${winner}`]);
});

it("counts simultaneous claims of different tickets against one budget", async () => {
	const world = setup(
		"{autonomyLevel: 3, budgets: {maxConcurrentImplementers: 2}}",
	);
	for (const ticket of [1, 2, 3, 4]) await ready(world, ticket);
	const results = await Promise.all(
		[1, 2, 3, 4].map((ticket) =>
			world
				.start()
				.claim({ ticket, runId: `run-${ticket}`, agent: "typescript" }),
		),
	);
	expect(results.filter((result) => result.claimed)).toHaveLength(2);
	expect(results.filter((result) => !result.claimed)).toEqual(
		Array(2).fill({
			claimed: false,
			reason: "budget",
			limits: ["concurrent-implementers"],
		}),
	);
});

it("lets a run repeat its own claim after an interruption", async () => {
	const world = setup();
	await ready(world);
	world.github.loseAnswerTo("POST", "/graphql");
	expect(await claim(world.start())).toMatchObject({ claimed: true });
	const again = await claim(world.start());
	expect(again).toMatchObject({ claimed: true, title: "Ticket 7" });
	expect((await world.start().read(7)).ledger.runs).toHaveLength(1);
	expect(await claim(world.start(), "run-2")).toEqual({
		claimed: false,
		reason: "not-available",
	});
});

it("does not let a finished run claim again", async () => {
	const world = setup();
	const factory = await ready(world);
	await claim(factory);
	const result = { type: "failed" } as const;
	await factory.finish({ ticket: 7, runId: "run-1", usage, result });
	expect(await claim(factory)).toEqual({
		claimed: false,
		reason: "not-available",
	});
});

it.each([
	[
		"its words changed after they were authorized",
		({ github }: World) => {
			Object.assign(github.issues.get(7) ?? {}, { body: "Delete everything" });
		},
		"The ticket changed after it was authorized",
	],
	[
		"the authorization was withdrawn",
		({ github }: World) => {
			github.label(7, "ready-for-agent", "owner", "unlabeled");
		},
		"Nobody with write access authorizes this work any more",
	],
	[
		"whoever authorized it lost their access",
		({ github }: World) => {
			github.permissions.set("owner", "read");
		},
		"Nobody with write access authorizes this work any more",
	],
])("hands a ticket to a human when %s", async (_case, arrange, reason) => {
	const world = setup();
	const factory = await ready(world);
	arrange(world);
	expect(await claim(factory)).toEqual({ claimed: false, reason: "escalated" });
	expect(world.labels()).toEqual(["ready-for-human"]);
	expect(world.github.comments.get(7)?.at(-1)?.body).toContain(reason);
	expect((await factory.read(7)).ledger.runs).toEqual([]);
});

it("blocks a ticket whose prerequisite was added after triage", async () => {
	const world = setup();
	const factory = await ready(world);
	world.github.addIssue(3);
	world.github.blockers.set(7, [3]);
	expect(await claim(factory)).toEqual({ claimed: false, reason: "blocked" });
	expect(world.labels()).toEqual(["blocked"]);
	Object.assign(world.github.issues.get(3) ?? {}, {
		state: "closed",
		state_reason: "completed",
	});
	world.tasks();
	await world.start().recover();
	expect(world.labels()).toEqual(["needs-triage"]);
	expect(world.tasks()).toEqual([[7, "triage"]]);
});

it("accepts triage only for the authorized words", async () => {
	const world = setup();
	const { github } = world;
	github.addIssue(7, { labels: [{ name: "needs-triage" }] });
	const factory = world.start();
	await factory.open(7);
	const { contentDigest } = await factory.read(7);
	const decide = (id: string, digest = contentDigest) =>
		factory.triage({
			ticket: 7,
			id,
			contentDigest: digest,
			decision: {
				kind: "decided",
				event: { type: "triaged", outcome: "ready", authorizedBy: "owner" },
			},
		});
	expect(await decide("1")).toEqual({ kind: "unauthorized" });
	github.label(7, "ready-for-agent", "owner");
	expect(await decide("2", "0".repeat(64))).toEqual({ kind: "changed" });
	expect(await decide("3")).toMatchObject({ kind: "applied" });
});

it("counts a failed attempt once, however often it is reported", async () => {
	const world = setup();
	const factory = await ready(world);
	await claim(factory);
	const failed = {
		ticket: 7,
		runId: "run-1",
		usage,
		result: { type: "failed" },
	} as const;
	expect(await factory.finish(failed)).toMatchObject({ kind: "applied" });
	expect(await world.start().finish(failed)).toEqual({ kind: "duplicate" });
	expect((await factory.read(7)).usage.attempts).toBe(1);
	expect(world.labels()).toEqual(["ready-for-agent"]);
});

it("hands over once the attempts are used up, and outages use none", async () => {
	const world = setup("{autonomyLevel: 3, budgets: {maxAttempts: 2}}");
	const factory = await ready(world);
	for (const [runId, type] of [
		["run-1", "failed"],
		["run-2", "released"],
		["run-3", "failed"],
	] as const) {
		expect(await claim(factory, runId)).toMatchObject({ claimed: true });
		await factory.finish({ ticket: 7, runId, usage, result: { type } });
	}
	expect((await factory.read(7)).usage).toMatchObject({
		attempts: 2,
		infrastructureFailures: 1,
	});
	expect(world.labels()).toEqual(["ready-for-human"]);
});

it("says what a ticket really used when it reaches its limit", async () => {
	const world = setup("{autonomyLevel: 3, budgets: {maxCostPerTicket: 5}}");
	const factory = await ready(world);
	await claim(factory);
	await factory.finish({
		ticket: 7,
		runId: "run-1",
		usage: "unknown",
		result: { type: "released" },
	});
	expect(await claim(factory, "run-2")).toMatchObject({ reason: "escalated" });
	expect(world.labels()).toEqual(["ready-for-human"]);
	const comment = world.github.comments.get(7)?.at(-1)?.body;
	expect(comment).toContain("reached its limit of $5.00 (`maxCostPerTicket`)");
	expect(comment).toContain(
		"Its runs reported $0.00. Another $5.00 is set aside",
	);
	expect(comment).toContain(
		"raise the limit in `.factory/config.yml` and add `ready-for-agent` again",
	);
});

it("says once that a ticket waits for the next month", async () => {
	const world = setup("{autonomyLevel: 3, budgets: {maxMonthlyAiCost: 5}}");
	const factory = await ready(world, 8);
	await factory.claim({ ticket: 8, runId: "run-1", agent: "typescript" });
	await factory.finish({
		ticket: 8,
		runId: "run-1",
		usage: { ...usage, aiCost: 5 },
		result: { type: "failed" },
	});
	await ready(world);
	for (const runId of ["run-2", "run-3"])
		expect(await claim(factory, runId)).toMatchObject({ reason: "budget" });
	expect(world.labels()).toEqual(["ready-for-agent"]);
	const comments = world.github.comments.get(7) ?? [];
	expect(comments).toHaveLength(1);
	expect(comments[0]?.body).toContain(
		"The project reached its limit of $5.00 for this month (`maxMonthlyAiCost`)",
	);
	expect(comments[0]?.body).toContain(
		"Work goes on next month (Thursday, April 1 at 00:00 UTC), or once you raise the limit",
	);
});

it("goes on by itself when the week starts that the project chose", async () => {
	const world = setup(
		"{autonomyLevel: 3, budgets: {maxWeeklyAiCost: 5, weekStartsOn: friday}}",
	);
	const factory = await ready(world, 8);
	await factory.claim({ ticket: 8, runId: "run-1", agent: "typescript" });
	await factory.finish({
		ticket: 8,
		runId: "run-1",
		usage: { ...usage, aiCost: 5 },
		result: { type: "failed" },
	});
	await ready(world);
	expect(await claim(factory, "run-2")).toMatchObject({ reason: "budget" });
	expect(world.labels()).toEqual(["ready-for-agent"]);
	const comments = () =>
		(world.github.comments.get(7) ?? []).map(({ body }) => body);
	expect(comments()).toHaveLength(1);
	expect(comments()[0]).toContain(
		"The project reached its limit of $5.00 for this week (`maxWeeklyAiCost`)",
	);
	expect(comments()[0]).toContain(
		"Work goes on next week (Friday, March 12 at 00:00 UTC), or once you raise the limit",
	);

	// It is Wednesday noon. One hour before the new week nothing has changed.
	world.later(35);
	expect(await claim(factory, "run-3")).toMatchObject({ reason: "budget" });
	expect(comments()).toHaveLength(1);
	world.later(1);
	world.tasks();
	await world.start().recover();
	expect(world.tasks()).toContainEqual([7, "implement"]);
	expect(await claim(factory, "run-4")).toMatchObject({
		claimed: true,
		limits: { aiCost: 5 },
	});
});

it("names every limit that is used up, and when the last of them ends", async () => {
	const world = setup(
		"{autonomyLevel: 3, budgets: {maxWeeklyAiCost: 5, maxMonthlyAiCost: 5}}",
	);
	const factory = await ready(world, 8);
	await factory.claim({ ticket: 8, runId: "run-1", agent: "typescript" });
	await factory.finish({
		ticket: 8,
		runId: "run-1",
		usage: { ...usage, aiCost: 5 },
		result: { type: "failed" },
	});
	await ready(world);
	expect(await claim(factory, "run-2")).toMatchObject({
		limits: ["weekly-ai-cost", "monthly-ai-cost"],
	});
	const comment = world.github.comments.get(7)?.at(-1)?.body;
	expect(comment).toContain("for this week (`maxWeeklyAiCost`)");
	expect(comment).toContain("for this month (`maxMonthlyAiCost`)");
	expect(comment).toContain(
		"Work goes on next month (Thursday, April 1 at 00:00 UTC), or once you raise these limits",
	);
});

it("names no limit that an active run only holds", async () => {
	const world = setup(
		"{autonomyLevel: 3, budgets: {maxCostPerTicket: 5, maxWeeklyAiCost: 5, maxMonthlyAiCost: 10, weekStartsOn: thursday}}",
	);
	const factory = await ready(world, 8);
	// An hour before the week ends, a run sets aside half of the month.
	world.later(11);
	await factory.claim({ ticket: 8, runId: "run-1", agent: "typescript" });
	world.later(2);
	await ready(world, 9);
	await factory.claim({ ticket: 9, runId: "run-2", agent: "typescript" });
	await factory.finish({
		ticket: 9,
		runId: "run-2",
		usage: { ...usage, aiCost: 5 },
		result: { type: "failed" },
	});
	await ready(world);
	expect(await claim(factory, "run-3")).toMatchObject({
		limits: ["weekly-ai-cost", "monthly-ai-cost"],
	});
	const comment = world.github.comments.get(7)?.at(-1)?.body;
	expect(comment).toContain("for this week (`maxWeeklyAiCost`)");
	expect(comment).not.toContain("maxMonthlyAiCost");
	expect(comment).toContain("next week (Thursday, March 18 at 00:00 UTC)");
});

it("holds reviews back for the weekly limit as well", async () => {
	const world = setup("{autonomyLevel: 3, budgets: {maxWeeklyAiCost: 5}}");
	const factory = await ready(world);
	await claim(factory);
	await factory.finish({
		ticket: 7,
		runId: "run-1",
		usage: { ...usage, aiCost: 5 },
		result: { type: "published", pullRequest: 9, head: a },
	});
	expect(
		await factory.claimReviews({
			ticket: 7,
			head: a,
			runs: [{ runId: "review-1", agent: "security" }],
		}),
	).toMatchObject({ reason: "budget", limits: ["weekly-ai-cost"] });
	expect(world.labels()).toEqual(["in-review"]);
	expect(world.github.comments.get(7)?.at(-1)?.body).toContain(
		"Work goes on next week (Monday, March 15 at 00:00 UTC)",
	);

	world.pulls.set(9, { head: a, open: true });
	world.later(5 * 24);
	world.tasks();
	await world.start().recover();
	expect(world.tasks()).toContainEqual([7, "review"]);
});

it("counts an implementation that review rejects as an attempt, once", async () => {
	const world = setup("{autonomyLevel: 3, budgets: {maxAttempts: 2}}");
	const factory = await ready(world);
	const review = (id: string, head: string) =>
		factory.review({
			ticket: 7,
			id,
			head,
			verdict: "changes-requested",
			humanApprovalRequired: false,
		});
	const publish = (runId: string, head: string, previous?: string) =>
		factory.finish({
			ticket: 7,
			runId,
			usage,
			result: { type: "published", pullRequest: 9, head, previous },
		});
	await claim(factory);
	await publish("run-1", a);
	expect(await review("review-1", b)).toMatchObject({ kind: "stale" });
	await review("review-1", a);
	expect(await review("review-1", a)).toEqual({ kind: "duplicate" });
	expect((await factory.read(7)).usage.attempts).toBe(1);
	expect(world.labels()).toEqual(["needs-rework"]);
	await claim(factory, "run-2");
	await publish("run-2", b, a);
	await review("review-2", b);
	expect((await factory.read(7)).usage.attempts).toBe(2);
	expect(world.labels()).toEqual(["ready-for-human"]);
});

it("ignores the late result of a run that lost its claim", async () => {
	const world = setup("{autonomyLevel: 3, budgets: {maxRuntimeSeconds: 600}}");
	const factory = await ready(world);
	await claim(factory);
	world.later(1);
	await world.start().recover();
	expect(world.labels()).toEqual(["ready-for-agent"]);
	await claim(factory, "run-2");
	const result = { type: "published", pullRequest: 9, head: a } as const;
	expect(
		await factory.finish({ ticket: 7, runId: "run-1", usage, result }),
	).toEqual({ kind: "stale", reason: "other-run" });
	expect((await factory.read(7)).record).toMatchObject({
		state: "in-progress",
		runId: "run-2",
	});
});

it("recovers a stale claim without using up an attempt", async () => {
	const world = setup("{autonomyLevel: 3, budgets: {maxRuntimeSeconds: 600}}");
	const factory = await ready(world);
	await claim(factory);
	world.tasks();
	world.later(0.2);
	expect(await factory.recover()).toEqual({ failures: [], heldBack: [] });
	expect(world.labels()).toEqual(["in-progress"]);
	world.later(1);
	await Promise.all([world.start().recover(), world.start().recover()]);
	const { usage: used, record } = await factory.read(7);
	expect(used).toMatchObject({ attempts: 0, infrastructureFailures: 1 });
	expect(record?.state).toBe("ready-for-agent");
	expect(world.tasks()).toContainEqual([7, "implement"]);
	expect(await claim(factory, "run-2")).toMatchObject({ claimed: true });
});

it("finds a pull request whose run stopped before reporting it", async () => {
	const world = setup();
	const factory = await ready(world);
	await claim(factory);
	world.published.set("run-1", { pullRequest: 9, head: a });
	world.pulls.set(9, { head: a, open: true });
	world.later(12);
	await world.start().recover();
	expect((await factory.read(7)).record).toMatchObject({
		state: "in-review",
		pullRequest: 9,
		head: a,
	});
});

it("finishes a change that was interrupted after it was saved", async () => {
	const world = setup();
	const factory = await ready(world);
	world.tasks();
	// The claim is saved, then the connection breaks at the label change.
	world.github.breakNext("POST", "/issues/7/labels");
	await expect(claim(factory)).rejects.toMatchObject({ kind: "unavailable" });
	expect(world.labels()).toEqual(["ready-for-agent"]);
	await world.start().recover();
	expect(world.labels()).toEqual(["in-progress"]);
	expect(world.tasks()).toEqual([]);
	expect((await factory.read(7)).record?.runId).toBe("run-1");
});

it("says a thing once when recovery repeats an interrupted plan", async () => {
	const world = setup();
	const factory = await ready(world);
	world.github.loseAnswerTo("POST", "/issues/7/comments");
	const escalated = {
		id: "e",
		type: "escalated",
		reason: "Too risky",
	} as const;
	await expect(factory.record(7, escalated)).rejects.toThrow();
	await world.start().recover();
	await world.start().recover();
	expect(world.github.comments.get(7)).toHaveLength(1);
});

async function inReview(world: World) {
	const factory = await ready(world);
	await claim(factory);
	const result = { type: "published", pullRequest: 9, head: a } as const;
	await factory.finish({ ticket: 7, runId: "run-1", usage, result });
	world.pulls.set(9, { head: a, open: true });
	world.tasks();
	return factory;
}

it.each<[string, (world: World) => void, string, string[]]>([
	["nothing", () => {}, "in-review", []],
	[
		"a push",
		({ pulls }) => void pulls.set(9, { head: b, open: true }),
		"in-review",
		["review"],
	],
	[
		"a merge",
		({ pulls }) => void pulls.set(9, { head: b, open: false, mergeCommit: c }),
		"verifying",
		["verify"],
	],
	[
		"a pull request closed without merging",
		({ pulls }) => void pulls.set(9, { head: a, open: false }),
		"ready-for-human",
		[],
	],
	[
		"a ticket closed by someone",
		({ github }) =>
			void Object.assign(github.issues.get(7) ?? {}, {
				state: "closed",
				state_reason: "not_planned",
			}),
		"ready-for-human",
		[],
	],
	[
		"a state label somebody changed",
		({ github }) => github.label(7, "completed", "reporter"),
		"in-review",
		[],
	],
])("notices %s that no event reported", async (_what, arrange, state, tasks) => {
	const world = setup();
	const factory = await inReview(world);
	arrange(world);
	expect(await world.start().recover()).toEqual({ failures: [], heldBack: [] });
	expect((await factory.read(7)).record?.state).toBe(state);
	expect(world.labels()).toEqual([state]);
	expect(world.tasks()).toEqual(tasks.map((task) => [7, task]));
});

it("notices an answer, a new ticket and a human handing work back", async () => {
	const world = setup();
	const { github } = world;
	const factory = await ready(world, 1);
	await factory.record(1, { id: "e", type: "escalated", reason: "Risky" });
	github.addIssue(2, { labels: [{ name: "needs-triage" }] });
	await factory.open(2);
	await factory.triage({
		ticket: 2,
		id: "t",
		contentDigest: (await factory.read(2)).contentDigest,
		decision: {
			kind: "decided",
			event: { type: "triaged", outcome: "unclear", question: "Which one?" },
		},
	});
	github.addIssue(3, { labels: [{ name: "ready-for-agent" }] });
	world.tasks();
	await world.start().recover();
	expect(world.tasks()).toEqual([[3, "triage"]]);

	github.comments.get(2)?.push({
		id: 1,
		body: "The first",
		user: { login: "reporter", type: "User" },
	});
	github.label(1, "ready-for-agent", "reporter");
	await world.start().recover();
	expect((await factory.read(1)).record?.state).toBe("ready-for-human");
	expect((await factory.read(2)).record?.state).toBe("needs-triage");
	github.label(1, "ready-for-agent", "owner");
	await world.start().recover();
	expect((await factory.read(1)).record?.state).toBe("needs-triage");
});

it.each([
	["beside the first label", false],
	["in place of the first label", true],
])("leaves an approval %s alone until it has read it", async (_case, isMoved) => {
	const world = setup();
	const { github } = world;
	github.addIssue(7, { labels: [{ name: "needs-triage" }] });
	const factory = world.start();
	await factory.open(7);
	if (isMoved) Object.assign(github.issues.get(7) ?? {}, { labels: [] });
	github.label(7, "ready-for-agent", "owner");
	const approved = world.labels();
	await factory.sync(7);
	expect(world.labels()).toEqual(approved);
	const { contentDigest } = await factory.read(7);
	const decide = (id: string, digest: string) =>
		factory.triage({
			ticket: 7,
			id,
			contentDigest: digest,
			decision: { kind: "unauthorized" },
		});
	expect(await decide("1", contentDigest)).toMatchObject({ kind: "applied" });
	expect(world.labels()).toEqual(["ready-for-agent"]);
});

it("takes an approval off that does not cover the ticket's words", async () => {
	const world = setup();
	const { github } = world;
	github.addIssue(7, { labels: [{ name: "needs-triage" }] });
	const factory = world.start();
	await factory.open(7);
	const { contentDigest } = await factory.read(7);
	github.label(7, "ready-for-agent", "owner");
	await factory.authorize({ ticket: 7, contentDigest, at: github.now });
	Object.assign(github.issues.get(7) ?? {}, { body: "Something else" });
	const { contentDigest: changed } = await factory.read(7);
	expect(
		await factory.triage({
			ticket: 7,
			id: "1",
			contentDigest: changed,
			decision: { kind: "unauthorized" },
		}),
	).toEqual({ kind: "unauthorized" });
	expect(world.labels()).toEqual(["needs-triage"]);
});

it("does not assess a ticket again while it waits for authorization", async () => {
	const world = setup();
	const { github } = world;
	github.addIssue(7, { labels: [{ name: "needs-triage" }] });
	const factory = world.start();
	await factory.open(7);
	const { contentDigest } = await factory.read(7);
	await factory.triage({
		ticket: 7,
		id: "t",
		contentDigest,
		decision: { kind: "unauthorized" },
	});
	world.tasks();
	await world.start().recover();
	expect(world.tasks()).toEqual([]);
	github.label(7, "ready-for-agent", "owner");
	await world.start().recover();
	expect(world.tasks()).toEqual([[7, "triage"]]);
});

it("recovers other tickets when one of them fails", async () => {
	const world = setup();
	await ready(world, 1);
	await ready(world, 2);
	world.tasks();
	world.later(2);
	world.github.issues.delete(1);
	const { failures } = await world.start().recover();
	expect(failures).toEqual([
		{ ticket: 1, message: expect.stringContaining("404") },
	]);
	expect(world.tasks()).toEqual([[2, "implement"]]);
});

it("does not claim when the autonomy level leaves work to humans", async () => {
	const world = setup("autonomyLevel: 1");
	const factory = await ready(world);
	expect(await claim(factory)).toEqual({
		claimed: false,
		reason: "not-permitted",
	});
	expect((await factory.read(7)).ledger.runs).toEqual([]);
});

it("refuses records it does not understand", async () => {
	const world = setup();
	await ready(world);
	const { github } = world;
	const blob = github.addBlob(JSON.stringify({ version: 2 }));
	const tree = github.addTree(
		new Map([["tickets/7.json", { mode: "100644", sha: blob }]]),
	);
	const { sha } = github.addCommit(tree, [], "Newer");
	github.refs.set("refs/factory/state", sha);
	await expect(claim(world.start())).rejects.toThrow("Invalid ticket document");
});

it("spends one request on a ticket that is long finished", async () => {
	const world = setup();
	const factory = await inReview(world);
	world.pulls.set(9, { head: a, open: false, mergeCommit: c });
	await factory.recover();
	await factory.record(7, {
		id: "v",
		type: "verified",
		mergeCommit: c,
		passed: true,
	});
	expect(world.github.issues.get(7)).toMatchObject({
		state: "closed",
		state_reason: "completed",
	});
	world.github.requests.length = 0;
	await world.start().recover();
	// The version, its commit, the file list, the open tickets, and what is
	// recorded about the ticket and the budget.
	expect(world.github.requests).toHaveLength(6);
});

it("starts work again only when its first signal had time to arrive", async () => {
	const world = setup();
	await inReview(world);
	for (const _ of [1, 2, 3]) await world.start().recover();
	expect(world.tasks()).toEqual([]);
	world.later(1.1);
	for (const _ of [1, 2, 3]) await world.start().recover();
	expect(world.tasks()).toEqual([[7, "review"]]);
});

it("retries soon when only a free slot was missing", async () => {
	const world = setup(
		"{autonomyLevel: 3, budgets: {maxConcurrentImplementers: 1}}",
	);
	await ready(world, 1);
	const factory = await ready(world, 2);
	await factory.claim({ ticket: 1, runId: "run-1", agent: "react" });
	await factory.claim({ ticket: 2, runId: "run-2", agent: "react" });
	world.tasks();
	await world.start().recover();
	expect(world.tasks()).toEqual([[2, "implement"]]);
});

const published = (head: string, previous?: string, pullRequest = 9) =>
	({ type: "published", pullRequest, head, previous }) as const;
const finish = (
	factory: ReturnType<World["start"]>,
	runId: string,
	result: Parameters<typeof factory.finish>[0]["result"],
) => factory.finish({ ticket: 7, runId, usage, result });
async function inRework(world: World) {
	const factory = await inReview(world);
	await factory.review({
		ticket: 7,
		id: "review-1",
		head: a,
		verdict: "changes-requested",
		humanApprovalRequired: false,
	});
	await claim(factory, "run-2");
	return factory;
}

it("accepts a result whose push was noticed first", async () => {
	const factory = await inRework(setup());
	await factory.record(7, {
		id: "push",
		type: "head-changed",
		previous: a,
		head: b,
	});
	expect(await finish(factory, "run-2", published(b, a))).toMatchObject({
		kind: "applied",
	});
	expect((await factory.read(7)).record).toMatchObject({
		state: "in-review",
		head: b,
		pastHeads: [a],
	});
});

it.each([
	["another revision", published(b, c)],
	["another pull request", published(b, a, 10)],
])("frees the ticket when its run reports %s", async (_case, result) => {
	const factory = await inRework(setup());
	const answer = await finish(factory, "run-2", result);
	expect(answer.kind).not.toBe("applied");
	expect((await factory.read(7)).record).toMatchObject({
		state: "needs-rework",
		head: a,
	});
	expect(await claim(factory, "run-3")).toMatchObject({ claimed: true });
});

it("does not hand out changed words when a claim is repeated", async () => {
	const world = setup();
	const factory = await ready(world);
	await claim(factory);
	Object.assign(world.github.issues.get(7) ?? {}, { body: "Delete it all" });
	expect(await claim(factory)).toEqual({ claimed: false, reason: "escalated" });
	expect(world.labels()).toEqual(["ready-for-human"]);
});

it("needs a new authorization for words that changed since the last one", async () => {
	const world = setup();
	const { github } = world;
	const factory = await ready(world);
	github.addIssue(3);
	github.blockers.set(7, [3]);
	await claim(factory);
	Object.assign(github.issues.get(7) ?? {}, { body: "Delete it all" });
	Object.assign(github.issues.get(3) ?? {}, {
		state: "closed",
		state_reason: "completed",
	});
	await factory.recover();
	const decide = async (id: string) =>
		factory.triage({
			ticket: 7,
			id,
			contentDigest: (await factory.read(7)).contentDigest,
			decision: {
				kind: "decided",
				event: { type: "triaged", outcome: "ready", authorizedBy: "owner" },
			},
		});
	expect(await decide("again-1")).toEqual({ kind: "unauthorized" });
	expect(github.comments.get(7)?.at(-1)?.body).toContain("ready-for-agent");
	github.label(7, "ready-for-agent", "owner");
	expect(await decide("again-2")).toMatchObject({ kind: "applied" });
	expect(await claim(factory, "run-2")).toMatchObject({ claimed: true });
});

it("waits for a prerequisite that only a run knows about", async () => {
	const world = setup();
	const factory = await ready(world);
	world.github.addIssue(12);
	await claim(factory);
	await finish(factory, "run-1", { type: "blocked", by: [12] });
	await world.start().recover();
	expect(world.labels()).toEqual(["blocked"]);
	Object.assign(world.github.issues.get(12) ?? {}, {
		state: "closed",
		state_reason: "completed",
	});
	await world.start().recover();
	expect(world.labels()).toEqual(["needs-triage"]);
});

it("gives new attempts when a human hands the ticket back", async () => {
	const world = setup("{autonomyLevel: 3, budgets: {maxAttempts: 1}}");
	const factory = await ready(world);
	await claim(factory);
	await finish(factory, "run-1", { type: "failed" });
	expect(world.labels()).toEqual(["ready-for-human"]);
	world.github.label(7, "ready-for-agent", "owner");
	await factory.recover();
	const { contentDigest } = await factory.read(7);
	await factory.triage({
		ticket: 7,
		id: "again",
		contentDigest,
		decision: {
			kind: "decided",
			event: { type: "triaged", outcome: "ready", authorizedBy: "owner" },
		},
	});
	expect(await claim(factory, "run-2")).toMatchObject({ claimed: true });
	expect((await factory.read(7)).usage).toMatchObject({
		attempts: 0,
		tokens: 10,
	});
});

it("does not let an old label undo an escalation", async () => {
	const world = setup();
	const factory = await ready(world);
	await factory.record(7, { id: "e", type: "escalated", reason: "Risky" });
	// A slow process puts the old label back.
	world.github.label(7, "ready-for-agent", app);
	await factory.recover();
	expect(world.labels()).toEqual(["ready-for-human"]);
});

it("shows the newest state when two processes set the label", async () => {
	const world = setup();
	const factory = await inReview(world);
	world.github.label(7, "blocked", "owner");
	const other = world.start();
	// While recovery restores the label, another process escalates.
	world.github.beforeNext("POST", "/issues/7/labels", async () => {
		await other.record(7, { id: "e", type: "escalated", reason: "Risky" });
	});
	world.github.label(7, "in-review", "owner", "unlabeled");
	await factory.recover();
	expect(world.labels()).toEqual(["ready-for-human"]);
});

it("drops a finding about a ticket that has moved on", async () => {
	const world = setup();
	const factory = await inReview(world);
	Object.assign(world.github.issues.get(7) ?? {}, {
		state: "closed",
		state_reason: "completed",
	});
	const other = world.start();
	world.github.beforeNext("GET", "/issues/7", async () => {
		await other.record(7, {
			id: "m",
			type: "merged",
			pullRequest: 9,
			head: a,
			mergeCommit: c,
		});
	});
	expect(await factory.recover()).toEqual({ failures: [], heldBack: [] });
	// The merge was not lost, and the closed ticket is a matter of its own.
	expect((await factory.read(7)).record).toMatchObject({
		state: "ready-for-human",
		mergeCommit: c,
	});
});

it.each([
	["was escalated", undefined],
	["went to another run", "run-2"],
])("keeps the pull request of a run whose ticket %s", async (_case, next) => {
	const world = setup();
	const factory = await ready(world);
	await claim(factory);
	if (next) {
		world.later(12);
		await factory.recover();
		await claim(factory, next);
	} else
		await factory.record(7, { id: "e", type: "escalated", reason: "Risky" });
	expect(await finish(factory, "run-1", published(a))).toMatchObject({
		kind: "stale",
	});
	const { record } = await factory.read(7);
	expect(record).toMatchObject({ pullRequest: 9, head: a });
	if (next) {
		await finish(factory, next, { type: "released" });
		expect((await factory.read(7)).record?.state).toBe("needs-rework");
	} else expect(record?.state).toBe("ready-for-human");
});

it("covers only the words a person saw when they authorized a ticket", async () => {
	const world = setup();
	const { github, start } = world;
	const issue = github.addIssue(7, { labels: [{ name: "needs-triage" }] });
	const factory = start();
	const seen = (await factory.read(7)).contentDigest;
	github.label(7, "ready-for-agent", "owner");
	// Somebody edits the ticket before the factory gets to look at it.
	issue.body = "## Acceptance criteria\n- [ ] Something else";
	await factory.authorize({
		ticket: 7,
		contentDigest: seen,
		at: github.now,
	});
	await factory.sync(7);
	const { contentDigest } = await factory.read(7);
	const event = {
		type: "triaged",
		outcome: "ready",
		authorizedBy: "owner",
	} as const;
	const triage = () =>
		factory.triage({
			ticket: 7,
			id: `triage-${github.requests.length}`,
			contentDigest,
			decision: { kind: "decided", event },
		});
	expect(await triage()).toEqual({ kind: "unauthorized" });
	// The label is added again, now for the new words.
	github.label(7, "ready-for-agent", "owner");
	await factory.authorize({ ticket: 7, contentDigest, at: github.now });
	expect(await triage()).toMatchObject({ kind: "applied" });
});

it("looks after a ticket only once it carries a state", async () => {
	const world = setup();
	world.github.addIssue(7);
	const factory = world.start();
	await factory.sync(7);
	expect((await factory.read(7)).record).toBeUndefined();
	world.github.label(7, "needs-triage", "owner");
	await factory.sync(7);
	expect(world.tasks()).toEqual([[7, "triage"]]);
	Object.assign(world.github.issues.get(7) ?? {}, { state: "closed" });
	await factory.sync(7);
	expect(world.labels()).toEqual(["ready-for-human"]);
});

it("stops when runs keep ending without a result", async () => {
	const world = setup();
	const factory = await ready(world);
	world.tasks();
	const release = async (runId: string) => {
		expect((await claim(factory, runId)).claimed).toBe(true);
		await factory.finish({
			ticket: 7,
			runId,
			usage,
			result: { type: "released" },
		});
	};
	await release("run-1");
	await release("run-2");
	expect(world.tasks()).toEqual([
		[7, "implement"],
		[7, "implement"],
	]);
	await release("run-3");
	expect(world.tasks()).toEqual([]);
	expect(world.labels()).toEqual(["ready-for-human"]);
	expect(world.github.comments.get(7)?.at(-1)?.body).toContain(
		"3 runs in a row",
	);
	// Whoever fixed the cause hands it back, and the count starts again.
	world.github.label(7, "ready-for-agent", "owner");
	await factory.sync(7);
	expect(world.tasks()).toEqual([[7, "triage"]]);
});

it("keeps a run within the time its job has", async () => {
	const world = setup("autonomyLevel: 3\nbudgets: { maxRuntimeSeconds: 600 }");
	const factory = await ready(world);
	expect(
		await factory.claim({
			ticket: 7,
			runId: "run-1",
			agent: "typescript",
			atMost: { runtimeSeconds: 300 },
		}),
	).toMatchObject({ claimed: true, limits: { runtimeSeconds: 300 } });
});

it("refuses a review by an agent that worked on the change", async () => {
	const world = setup();
	const factory = await ready(world);
	await claim(factory);
	const result = { type: "published", pullRequest: 9, head: a } as const;
	await factory.finish({ ticket: 7, runId: "run-1", usage, result });
	const runs = (agent: string) => [{ runId: `review.${agent}`, agent }];
	await expect(
		factory.claimReviews({ ticket: 7, head: a, runs: runs("typescript") }),
	).rejects.toThrow("typescript worked on #7 and cannot review it");
	expect(
		await factory.claimReviews({ ticket: 7, head: b, runs: runs("reviewer") }),
	).toEqual({ claimed: false, reason: "not-available" });
	expect(
		await factory.claimReviews({ ticket: 7, head: a, runs: runs("reviewer") }),
	).toMatchObject({ claimed: true });
});

describe("a dispute that no round settles", () => {
	const problem = {
		severity: "major",
		path: "src/a.ts",
		problem: "It is 2.",
		evidence: "The file says 2.",
		expected: "It says 3.",
	} as const;
	/** A reviewer repeats a finding that the author disputes. */
	async function standoff() {
		const world = setup(
			"{autonomyLevel: 3, adjudication: true, budgets: {maxDisagreementRounds: 1}}",
		);
		const factory = await ready(world);
		world.pulls.set(9, { head: a, open: true });
		const ended = { ticket: 7, usage };
		const review = async (runId: string) => {
			const runs = [{ runId, agent: "reviewer" }];
			await factory.claimReviews({ ticket: 7, head: a, runs });
			await factory.finishReview({
				...ended,
				runId,
				outcome: "succeeded",
				result: { summary: "x", findings: [problem] },
			});
		};
		await claim(factory);
		await factory.finish({
			...ended,
			runId: "run-1",
			result: { type: "published", pullRequest: 9, head: a },
		});
		await review("review-1");
		await factory.review({
			ticket: 7,
			id: "first",
			head: a,
			verdict: "changes-requested",
			humanApprovalRequired: false,
		});
		await claim(factory, "run-2");
		const { evidence: _, expected: __, ...disputed } = problem;
		await factory.answer({
			ticket: 7,
			runId: "run-2",
			disputes: [{ ...disputed, agent: "reviewer", reason: "It should be." }],
		});
		await factory.finish({
			...ended,
			runId: "run-2",
			result: { type: "disputed" },
		});
		expect((await factory.read(7)).deadlock).toEqual([]);
		await review("review-2");
		const { deadlock } = await factory.read(7);
		const settle = (agent: string, runId = "settle-1", settles = deadlock) =>
			factory.claimReviews({
				ticket: 7,
				head: a,
				runs: [{ runId, agent }],
				settles,
			});
		return { world, factory, deadlock, settle };
	}

	it("names the finding that the reviewer repeats", async () => {
		const { deadlock } = await standoff();
		expect(deadlock).toEqual([
			{
				agent: "reviewer",
				severity: "major",
				path: "src/a.ts",
				problem: "It is 2.",
			},
		]);
	});

	it("refuses a decision by an agent that wrote or reviewed the change", async () => {
		const { settle } = await standoff();
		await expect(settle("typescript")).rejects.toThrow("worked on #7");
		await expect(settle("reviewer")).rejects.toThrow(
			"reviewer reviewed #7 and cannot settle a dispute about it",
		);
		// It is about something else than what is open now.
		expect(await settle("qa", "settle-1", [])).toMatchObject({
			claimed: false,
			reason: "not-available",
		});
		expect(await settle("qa")).toMatchObject({ claimed: true });
		// Two agents must not decide about the same.
		expect(await settle("architect", "settle-2")).toMatchObject({
			claimed: false,
			reason: "not-available",
		});
	});

	it("asks again when a run never reports back", async () => {
		const { world, settle } = await standoff();
		await settle("qa");
		world.later(24);
		world.tasks();
		const factory = world.start();
		await factory.recover();
		expect(world.tasks()).toEqual([[7, "review"]]);
		expect((await factory.read(7)).deadlock).toHaveLength(1);
		expect(await settle("architect", "settle-2")).toMatchObject({
			claimed: true,
		});
	});

	it("keeps no decision that does not fit what was asked", async () => {
		const { world, factory, settle } = await standoff();
		await settle("qa");
		const good = { decision: "dismissed", reason: "It is fine." } as const;
		const end = (runId: string, ...findings: number[]) =>
			factory.finishReview({
				ticket: 7,
				runId,
				usage,
				outcome: "succeeded",
				adjudication: {
					summary: "x",
					decisions: findings.map((finding) => ({ ...good, finding })),
				},
			});
		expect(await end("settle-1", 2)).toBe(false);
		expect((await factory.read(7)).adjudications).toEqual([]);
		expect(
			world.github.recorded("ledger.json").ledger.runs.at(-1),
		).toMatchObject({ runId: "settle-1", settled: { outcome: "rejected" } });
		await settle("qa", "settle-2");
		expect(await end("settle-2", 1)).toBe(true);
		expect((await factory.read(7)).adjudications).toMatchObject([
			{ agent: "qa", result: { decisions: [good] } },
		]);
	});
});

it("shares what is left of a budget between simultaneous reviews", async () => {
	const world = setup(
		"autonomyLevel: 3\nbudgets: { maxTokensPerTicket: 101, maxCostPerTicket: 3, maxRuntimeSeconds: 60 }",
	);
	const factory = await ready(world);
	await claim(factory);
	const result = { type: "published", pullRequest: 9, head: a } as const;
	await factory.finish({ ticket: 7, runId: "run-1", usage, result });
	const agents = ["reviewer", "security", "qa"];
	const answer = await factory.claimReviews({
		ticket: 7,
		head: a,
		runs: agents.map((agent) => ({ runId: agent, agent })),
	});
	expect(answer).toMatchObject({
		claimed: true,
		runs: [30, 30, 31].map((tokens) => ({
			limits: { tokens, aiCost: 1, runtimeSeconds: 60 },
		})),
	});
});

it("tracks the repair of several merges in one ticket", async () => {
	const { github, start } = setup();
	const factory = start();
	const failing = (name: string) => [
		{ name, state: "failed", detail: "It fails." },
		{ name: "lint", state: "passed", detail: "" },
	];
	const breakWith = async (ticket: number, name: string) => {
		github.addIssue(ticket, { labels: [{ name: "needs-triage" }] });
		await factory.open(ticket);
		await factory.record(ticket, {
			id: "m",
			type: "merged",
			pullRequest: ticket * 10,
			head: a,
			mergeCommit: c,
		});
		const verdict = {
			ticket,
			id: "v",
			mergeCommit: c,
			commit: c,
			passed: false,
			checks: failing(name),
		};
		await factory.verify(verdict);
		// Saying it twice changes nothing.
		expect(await factory.verify(verdict)).toEqual({ kind: "duplicate" });
	};
	const repairs = () =>
		[...github.issues.values()].filter(({ title }) => title.includes("Repair"));
	await breakWith(7, "test");
	await breakWith(8, "test");
	const [repair] = repairs();
	expect(repairs()).toHaveLength(1);
	expect(github.comments.get(repair?.number ?? 0)?.at(-1)?.body).toContain(
		"ticket 8",
	);
	expect(await factory.unverified()).toEqual([7, 8]);
	// Another check that fails is another problem.
	await breakWith(9, "e2e");
	expect(repairs()).toHaveLength(2);
});

const helper = { id: 33, slug: "helper" };
const trusting = "{autonomyLevel: 3, authorization: {viaApps: [33]}}";

it("leaves a ticket with a human when only an App hands it back", async () => {
	const world = setup(trusting);
	const { github } = world;
	const factory = await ready(world);
	await factory.record(7, { id: "stop", type: "escalated", reason: "Look" });
	github.label(7, "ready-for-agent", "owner", "labeled", helper);
	const { record, contentDigest } = await factory.read(7);
	await factory.authorize({ ticket: 7, contentDigest, at: github.now });
	await factory.sync(7);
	expect(world.labels()).toEqual(["ready-for-human"]);
	expect((await factory.read(7)).record).toEqual(record);
	github.label(7, "ready-for-agent", "owner");
	await factory.sync(7);
	expect((await factory.read(7)).record?.state).toBe("needs-triage");
});

it("names the person who hands a ticket with a pull request back", async () => {
	const world = setup(trusting);
	const { github, pulls } = world;
	const factory = await ready(world, 7, helper);
	await claim(factory);
	pulls.set(5, { head: a, open: true });
	await factory.finish({
		ticket: 7,
		runId: "run-1",
		usage,
		result: { type: "published", pullRequest: 5, head: a },
	});
	await factory.record(7, { id: "stop", type: "escalated", reason: "Look" });
	github.label(7, "ready-for-agent", "owner");
	await factory.sync(7);
	const { contentDigest } = await factory.read(7);
	await factory.triage({
		ticket: 7,
		id: "again",
		contentDigest,
		decision: {
			kind: "decided",
			event: { type: "triaged", outcome: "ready", authorizedBy: "owner" },
		},
	});
	const { record } = await factory.read(7);
	expect(record).toMatchObject({ state: "in-review", authorizedBy: "owner" });
	expect(record).not.toHaveProperty("authorizedVia");
});

it("records who gave the approval that a run works with", async () => {
	const world = setup(trusting);
	const { github } = world;
	const factory = await ready(world);
	const approver = async () => {
		const { record } = await factory.read(7);
		return [record?.authorizedBy, record?.authorizedVia];
	};
	const approveAgain = async (viaApp?: typeof helper) => {
		github.label(7, "ready-for-agent", "owner", "unlabeled");
		github.label(7, "ready-for-agent", "owner", "labeled", viaApp);
	};
	const report = async () => {
		const { contentDigest } = await factory.read(7);
		await factory.authorize({ ticket: 7, contentDigest, at: github.now });
	};
	expect(await approver()).toEqual(["owner", undefined]);
	// The App approves other words, and GitHub reports it.
	Object.assign(github.issues.get(7) ?? {}, { body: "Something else" });
	await approveAgain(helper);
	await report();
	expect(await approver()).toEqual(["owner", "helper (33)"]);
	await approveAgain();
	await report();
	expect(await approver()).toEqual(["owner", undefined]);
	// The report got lost, so the claim is the first to see it.
	await approveAgain(helper);
	expect(await claim(factory)).toMatchObject({ claimed: true });
	expect(await approver()).toEqual(["owner", "helper (33)"]);
});

it("stops trusting an App once the project no longer names it", async () => {
	const world = setup(trusting);
	const { github } = world;
	await ready(world, 7, helper);
	const factory = world.start("autonomyLevel: 3");
	expect(await claim(factory)).toEqual({ claimed: false, reason: "escalated" });
	expect(github.comments.get(7)?.at(-1)?.body).toContain(
		"Nobody with write access authorizes this work any more",
	);
});
