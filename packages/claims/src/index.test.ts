import { expect, it } from "vitest";
import { createClient } from "../../../adapters/github/src/client.js";
import { issueTracker } from "../../../adapters/github/src/issues.js";
import { stateStore } from "../../../adapters/github/src/state.js";
import { app, FakeGitHub } from "../../../tests/support/fake-github.js";
import { parseProjectConfig } from "../../config/src/index.js";
import type { ScheduledWork } from "../../lifecycle/src/index.js";
import { ticketCoordinator } from "./index.js";
import type { PullRequests } from "./ports.js";

const a = "a".repeat(40);
const b = "b".repeat(40);
const c = "c".repeat(40);
const usage = {
	tokens: 10,
	requests: 1,
	aiCost: 0,
	infrastructureCost: 0,
	generatedTickets: 0,
};
type Pull = Awaited<ReturnType<PullRequests["read"]>>;

function setup(settings = "autonomyLevel: 3") {
	const github = new FakeGitHub();
	const clock = { now: new Date("2027-03-10T12:00:00Z") };
	const scheduled: [number, ScheduledWork][] = [];
	const pulls = new Map<number, Pull>();
	const published = new Map<string, { pullRequest: number; head: string }>();
	const client = () =>
		createClient({
			transport: github.transport,
			repository: "acme/shop",
			wait: async () => {},
		});
	/** A new process, which knows only what GitHub remembers. */
	const start = () =>
		ticketCoordinator({
			config: parseProjectConfig(settings),
			store: stateStore(client()),
			tracker: issueTracker(client(), app.login),
			pulls: {
				async read(number) {
					const pull = pulls.get(number);
					if (!pull) throw Error(`No pull request ${number}`);
					return pull;
				},
				publishedBy: async (_, runId) => published.get(runId),
			},
			schedule: async (ticket, work) => void scheduled.push([ticket, work]),
			now: () => clock.now,
			wait: async () => {},
		});
	const tasks = () => scheduled.splice(0).map(([n, work]) => [n, work.task]);
	const labels = (n = 7) => github.issues.get(n)?.labels.map((l) => l.name);
	const later = (hours: number) => {
		clock.now = new Date(clock.now.getTime() + hours * 3_600_000);
	};
	return { github, start, tasks, labels, later, pulls, published };
}
type World = ReturnType<typeof setup>;

/** Takes a ticket through triage, the way its owner and a planner would. */
async function ready(world: World, ticket = 7) {
	const { github, start } = world;
	github.addIssue(ticket, { labels: [{ name: "needs-triage" }] });
	const factory = start();
	await factory.open(ticket);
	github.label(ticket, "ready-for-agent", "owner");
	const { contentDigest } = await factory.read(ticket);
	const event = {
		type: "triaged",
		outcome: "ready",
		authorizedBy: "owner",
	} as const;
	expect(
		await factory.triage({
			ticket,
			id: `triage-${ticket}`,
			contentDigest,
			decision: { kind: "decided", event },
		}),
	).toMatchObject({ kind: "applied" });
	return factory;
}
const claim = (factory: ReturnType<World["start"]>, runId = "run-1") =>
	factory.claim({ ticket: 7, runId });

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
			world.start().claim({ ticket, runId: `run-${ticket}` }),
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
	world.github.loseAnswerTo("PATCH", "/git/refs/factory/state");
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
	expect(await factory.recover()).toEqual({ failures: [] });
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
	["nothing", () => {}, "in-review", ["review"]],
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
		["review"],
	],
])("notices %s that no event reported", async (_what, arrange, state, tasks) => {
	const world = setup();
	const factory = await inReview(world);
	arrange(world);
	expect(await world.start().recover()).toEqual({ failures: [] });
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
	// The version, its commit, the file list, the open tickets, both documents.
	expect(world.github.requests).toHaveLength(6);
});
