import { expect, it } from "vitest";
import {
	a,
	b,
	c,
	ready,
	setup,
	usage,
	type World,
} from "../../../tests/support/claims-world.js";
import type { RunResult } from "./index.js";

const settings = (breakers: string, more = "") =>
	`{autonomyLevel: 3, breakers: {${breakers}}${more}}`;
/** One run on a new ticket, from its claim to its result. */
async function runOn(
	world: World,
	ticket: number,
	result: RunResult,
	over: { usage?: Partial<typeof usage>; detail?: string } = {},
) {
	const factory = await ready(world, ticket);
	const runId = `run-${ticket}`;
	const claimed = await factory.claim({ ticket, runId, agent: "typescript" });
	if (claimed.claimed)
		await factory.finish({
			ticket,
			runId,
			result,
			...over,
			usage: { ...usage, ...over.usage },
		});
	world.tasks();
	return claimed;
}
const failed = { type: "failed" } as const;
const released = { type: "released" } as const;
const published = (pullRequest: number) =>
	({ type: "published", pullRequest, head: a }) as const;
const refused = { claimed: false, reason: "paused" };

const pauses = ({ github }: World) =>
	github.recorded("operations.json")?.pauses ?? [];
/** The factory's own issues that tell people about a pause. */
const notices = ({ github }: World) =>
	[...github.issues.values()].filter(({ body }) =>
		body?.startsWith("<!-- factory:pause "),
	);
const audit = ({ github }: World, ticket: number) =>
	github.recorded(`audit/${ticket}.json`)?.entries ?? [];

it("stops new work after too many failures until a person resumes it", async () => {
	const world = setup(settings("failedImplementations: 2"));
	const { github, start } = world;
	await runOn(world, 1, failed, { detail: "No file changed" });
	expect(pauses(world)).toEqual([]);
	await runOn(world, 2, failed, { detail: `It left ghp_${"x".repeat(36)}` });
	expect(pauses(world)).toMatchObject([
		{ operations: ["implementation"], problems: [{}, {}] },
	]);
	const [notice, ...others] = notices(world);
	expect(others).toEqual([]);
	expect(notice).toMatchObject({
		title: "The factory paused work on changes",
		state: "open",
		// It is no ticket, so nobody works on it.
		labels: [],
	});
	expect(notice?.body).toContain("ticket 1: No file changed");
	expect(notice?.body).not.toContain("ghp_");

	const factory = await ready(world, 3);
	expect(world.tasks()).toEqual([[3, "triage"]]);
	const claim = { ticket: 3, runId: "run-3", agent: "typescript" };
	expect(await factory.claim(claim)).toEqual(refused);
	await factory.recover();
	expect(world.tasks()).toEqual([]);

	const number = notice?.number ?? 0;
	github.close(number, "stranger");
	expect(await start().readNotice(number)).toBe("unchanged");
	expect(notice?.state).toBe("open");
	expect(github.comments.get(number)?.at(-1)?.body).toContain("write access");
	expect(await start().claim(claim)).toEqual(refused);

	github.close(number, "owner");
	expect(await start().readNotice(number)).toBe("resumed");
	expect(await start().readNotice(number)).toBe("unchanged");
	expect(pauses(world)).toMatchObject([{ resumed: { by: "owner" } }]);
	await start().recover();
	// The start of ticket 1 came before the pause, and may still arrive.
	expect(world.tasks()).toEqual([
		[2, "implement"],
		[3, "implement"],
	]);
	expect(await start().claim(claim)).toMatchObject({ claimed: true });
	// Counting starts again.
	await start().finish({ ticket: 3, runId: "run-3", usage, result: failed });
	expect(pauses(world)).toHaveLength(1);
	expect(notice?.state).toBe("closed");
});

it("does not count failures that a success or a week lies between", async () => {
	const world = setup(settings("failedImplementations: 2"));
	await runOn(world, 1, failed);
	await runOn(world, 2, published(9));
	await runOn(world, 3, failed);
	world.later(24 * 7);
	await runOn(world, 4, failed);
	expect(pauses(world)).toEqual([]);
	await runOn(world, 5, failed);
	expect(pauses(world)).toHaveLength(1);
});

it("stops all agents after an outage, and says nothing about the work", async () => {
	const world = setup(settings("outages: 2, failedImplementations: 1"));
	await runOn(world, 1, published(9));
	await runOn(world, 2, released);
	await runOn(world, 3, released);
	expect(pauses(world)).toMatchObject([
		{ breaker: "outages", operations: ["implementation", "review"] },
	]);
	expect(await runOn(world, 4, released)).toEqual(refused);
	const reviews = { ticket: 1, head: a, runs: [{ runId: "r", agent: "qa" }] };
	expect(await world.start().claimReviews(reviews)).toEqual(refused);
});

it("stops all agents once they spent too much within a day", async () => {
	const world = setup(settings("dailyAiCost: 5"));
	const costs = { usage: { aiCost: 3 } };
	await runOn(world, 1, published(9), costs);
	world.later(25);
	await runOn(world, 2, published(10), costs);
	expect(pauses(world)).toEqual([]);
	await runOn(world, 3, published(11), costs);
	expect(pauses(world)).toMatchObject([
		{ operations: ["implementation", "review"] },
	]);
	const [notice] = notices(world);
	expect(notice?.body).toContain("Runs cost 6, and 5 is allowed");
	world.later(1);
	world.github.close(notice?.number ?? 0, "owner");
	await world.start().recover();
	// The person knew about these costs.
	expect(await runOn(world, 4, published(12), costs)).toMatchObject({
		claimed: true,
	});
	expect(pauses(world)).toHaveLength(1);
});

it("counts the cost of runs that were under way when a pause ended", async () => {
	const world = setup(settings("dailyAiCost: 5"));
	const factory = await ready(world, 2);
	const claim = { ticket: 2, runId: "run-2", agent: "typescript" };
	await factory.claim(claim);
	await runOn(world, 1, published(9), { usage: { aiCost: 5 } });
	world.later(1);
	world.github.close(notices(world)[0]?.number ?? 0, "owner");
	await factory.recover();
	world.later(1);
	const costs = { ...usage, aiCost: 5 };
	const result = published(10);
	await factory.finish({ ticket: 2, runId: "run-2", usage: costs, result });
	expect(pauses(world)).toHaveLength(2);
});

it("counts changes that fail the project's checks in a row", async () => {
	const world = setup(settings("failedChecks: 2"));
	const review = (ticket: number, failedChecks?: string[]) =>
		world.start().review({
			ticket,
			id: `review-${ticket}`,
			head: a,
			verdict: failedChecks ? "changes-requested" : "approved",
			humanApprovalRequired: false,
			...(failedChecks && { failedChecks }),
		});
	for (const ticket of [1, 2, 3, 4])
		await runOn(world, ticket, published(ticket + 10));
	await review(1, ["ci"]);
	await review(2);
	await review(3, ["ci"]);
	expect(pauses(world)).toEqual([]);
	await review(4, ["ci"]);
	expect(pauses(world)).toMatchObject([
		{
			breaker: "failedChecks",
			problems: [{ ticket: 3, detail: `ci failed on ${a}` }, { ticket: 4 }],
		},
	]);
});

/** Tickets that people were told they can merge. */
async function mergeable(world: World, ...tickets: number[]) {
	for (const ticket of tickets) {
		await runOn(world, ticket, published(ticket + 10));
		world.pulls.set(ticket + 10, { head: a, open: true });
		await world.start().review({
			ticket,
			id: `review-${ticket}`,
			head: a,
			verdict: "approved",
			humanApprovalRequired: false,
		});
	}
}
/** A person merges the work for a ticket, and then its checks end. */
async function merge(world: World, ticket: number, passed: boolean) {
	const factory = world.start();
	world.pulls.set(ticket + 10, {
		head: a,
		open: false,
		mergeCommit: c,
		mergedBy: "owner",
	});
	await factory.sync(ticket);
	await factory.verify({
		ticket,
		id: `verify-${ticket}`,
		mergeCommit: c,
		commit: c,
		passed,
		checks: [{ name: "ci", state: passed ? "passed" : "failed", detail: "" }],
	});
	return factory;
}

it("holds back every merge while the development branch is broken", async () => {
	const world = setup();
	await mergeable(world, 1, 2, 3);
	expect(world.gates.map(({ isPaused }) => isPaused)).toEqual([
		false,
		false,
		false,
	]);
	world.gates.length = 0;
	world.later(1);
	const factory = await merge(world, 1, false);
	expect(pauses(world)).toMatchObject([
		{ breaker: "failedVerifications", operations: ["merge"] },
	]);
	// The other two, and nothing about the one that was merged.
	expect(world.gates).toMatchObject([
		{ state: "ready-to-merge", isPaused: true },
		{ state: "ready-to-merge", isPaused: true },
	]);
	// Work goes on. What gets ready meanwhile is held back too.
	world.gates.length = 0;
	await mergeable(world, 4);
	expect(world.gates).toMatchObject([{ isPaused: true }]);

	// The repair has to get in.
	const [repair] = [...world.github.issues.values()].filter(({ body }) =>
		body?.startsWith("<!-- factory:corrective "),
	);
	const ticket = repair?.number ?? 0;
	world.gates.length = 0;
	await mergeable(world, ticket);
	expect(world.gates).toMatchObject([{ isPaused: false }]);

	world.gates.length = 0;
	world.later(1);
	const number = notices(world)[0]?.number ?? 0;
	world.github.close(number, "owner");
	await factory.readNotice(number);
	expect(world.gates.map(({ isPaused }) => isPaused)).toEqual([
		false,
		false,
		false,
	]);
	await factory.readNotice(number);
	expect(world.gates).toHaveLength(3);
});

it("lets the repair in even if opening its ticket was interrupted", async () => {
	const world = setup(settings("createdTickets: 1"));
	await mergeable(world, 1);
	world.github.loseAnswerTo("POST", "/issues");
	await merge(world, 1, false).catch(() => {});
	await world.start().recover();
	const [repair, ...others] = [...world.github.issues.values()].filter(
		({ body }) => body?.startsWith("<!-- factory:corrective "),
	);
	expect(others).toEqual([]);
	expect(pauses(world)).toMatchObject([
		{ breaker: "failedVerifications" },
		{ breaker: "createdTickets" },
	]);
	world.gates.length = 0;
	await mergeable(world, repair?.number ?? 0);
	expect(world.gates).toMatchObject([{ isPaused: false }]);
});

it("holds merges back again when one breaks while a pause ends", async () => {
	const world = setup();
	await mergeable(world, 1, 2, 3, 4);
	await merge(world, 1, false);
	const show = world.gates.push.bind(world.gates);
	let count = 0;
	// GitHub breaks down after the first commit was let go.
	world.gates.push = (gate) => {
		if (++count > 1) throw Error("GitHub is down");
		return show(gate);
	};
	world.later(1);
	const first = notices(world)[0]?.number ?? 0;
	world.github.close(first, "owner");
	await expect(world.start().readNotice(first)).rejects.toThrow(
		"GitHub is down",
	);
	world.later(1);
	await merge(world, 2, false);
	// People can end the new pause, although not every commit shows it.
	expect(notices(world)).toHaveLength(2);
	await expect(world.start().readNotice(first)).rejects.toThrow();
	world.gates.push = show;
	world.gates.length = 0;
	expect(await world.start().readNotice(first)).toBe("unchanged");
	const held = world.gates.filter(({ evidence }) => evidence === "paused-p2");
	expect(held.length).toBeGreaterThanOrEqual(2);
	expect(held.every(({ isPaused }) => isPaused)).toBe(true);
	expect(world.gates.some(({ evidence }) => /^resumed/.test(evidence))).toBe(
		false,
	);
	expect(pauses(world)).toMatchObject([
		{ shown: "resumed" },
		{ shown: "paused" },
	]);
});

it("opens no more tickets of its own once there are too many", async () => {
	const world = setup(settings("createdTickets: 1, failedVerifications: 5"));
	await mergeable(world, 1, 2);
	const mine = () =>
		[...world.github.issues.values()].filter(({ user }) => user.type === "Bot");
	await merge(world, 1, false);
	expect(pauses(world)).toMatchObject([{ operations: ["ticket-creation"] }]);
	expect(mine()).toHaveLength(2);
	for (const issue of mine()) issue.state = "closed";
	await merge(world, 2, false);
	expect(mine()).toHaveLength(2);
	expect(
		world.github.comments
			.get(2)
			?.map(({ body }) => body)
			.join(),
	).toContain("nothing tracks the repair");
});

it("finishes an interrupted pause, and replaces a notice that is gone", async () => {
	for (const interrupt of ["breakNext", "loseAnswerTo"] as const) {
		const world = setup(settings("failedImplementations: 1"));
		const { github, start } = world;
		await ready(world, 1);
		await start().claim({ ticket: 1, runId: "run-1", agent: "typescript" });
		github[interrupt]("POST", "/issues");
		await start()
			.finish({ ticket: 1, runId: "run-1", usage, result: failed })
			.catch(() => {});
		// It holds, whether or not anybody was told.
		expect(await runOn(world, 2, failed)).toEqual(refused);
		await start().recover();
		expect(notices(world)).toHaveLength(1);

		github.issues.delete(notices(world)[0]?.number ?? 0);
		await start().recover();
		const [notice] = notices(world);
		github.close(notice?.number ?? 0, "owner", b);
		await start().recover();
		// A commit message closed it, and nobody may have meant that.
		expect(pauses(world)[0].resumed).toBeUndefined();
		// A merged pull request did, which GitHub reports as its author's act.
		github.close(notice?.number ?? 0, "owner");
		github.mention(notice?.number ?? 0, github.now.toISOString());
		await start().recover();
		expect(pauses(world)[0].resumed).toBeUndefined();
		github.now = new Date(github.now.getTime() + 3_600_000);
		github.close(notice?.number ?? 0, "owner");
		await start().recover();
		expect(pauses(world)[0].resumed).toMatchObject({ by: "owner" });
	}
});

it("records who did what to which commit, what it cost and what came of it", async () => {
	const world = setup();
	await runOn(world, 1, released, { detail: `Bearer ${"s3cret".repeat(4)}` });
	const factory = world.start();
	await factory.claim({ ticket: 1, runId: "again", agent: "typescript" });
	const result = published(11);
	await factory.finish({ ticket: 1, runId: "again", usage, result });
	world.pulls.set(11, { head: a, open: true });
	const review = { head: a, verdict: "approved" } as const;
	await factory.review({
		ticket: 1,
		id: "review:1",
		...review,
		humanApprovalRequired: true,
	});
	await factory.record(1, {
		id: "approval",
		type: "approved",
		head: a,
		approvedBy: "maintainer",
	});
	await merge(world, 1, true);
	const entries = audit(world, 1);
	expect(
		entries.map(
			({ type, event, by, runId, outcome, to }: Record<string, string>) =>
				[event ?? type, by ?? runId, outcome ?? to].join(" "),
		),
	).toEqual([
		"triaged owner ready-for-agent",
		"claimed run-1 in-progress",
		"released run-1 ready-for-agent",
		"run-ended run-1 infrastructure-failure",
		"claimed again in-progress",
		"published again in-review",
		"run-ended again succeeded",
		"reviewed  needs-approval",
		"approved maintainer ready-to-merge",
		"merged owner verifying",
		"verified  completed",
	]);
	expect(entries.at(3)).toMatchObject({ usage, detail: "Bearer [redacted]" });
	expect(entries.at(-1)).toMatchObject({
		revision: a,
		mergeCommit: c,
		pullRequest: 11,
		detail: "passed",
	});
	// A repetition adds nothing.
	await merge(world, 1, true);
	expect(audit(world, 1)).toEqual(entries);
});

it("records what a run reports after it was given up, once", async () => {
	const world = setup();
	const factory = await ready(world, 1);
	await factory.claim({ ticket: 1, runId: "slow", agent: "typescript" });
	world.later(24);
	await factory.recover();
	const late = { ticket: 1, runId: "slow", usage, result: published(11) };
	await factory.finish(late);
	await factory.finish(late);
	expect(audit(world, 1).slice(-2)).toMatchObject([
		{ type: "run-ended", usage: "unknown" },
		{ type: "run-ended", usage, detail: "It reported after it was given up" },
	]);
});
