import { expect, it, vi } from "vitest";
import type { FakeStep } from "../../../packages/execution/src/index.js";
import {
	finding,
	published,
	reviewed,
	reviewing,
	ticket,
	usage,
} from "../../../tests/support/factory-world.js";

// Each test starts many Git processes, which take longer on a busy machine.
vi.setConfig({ testTimeout: 30_000 });

/** What an author answers to its reviewers. */
const reworked = (
	edit: Record<string, string>,
	...disputes: { finding: number; reason: string }[]
): FakeStep => ({
	edit,
	output: {
		status: "completed",
		title: "Correct a",
		description: "It is 3.",
		disputes,
	},
	usage,
});
const disputed = (...findings: number[]): FakeStep => ({
	output: {
		status: "disputed",
		disputes: findings.map((number) => ({
			finding: number,
			reason: "The ticket asks for 2, @owner.",
		})),
	},
	usage,
});
const correction = { "src/a.ts": "export const a = 3;\n" };

it("returns blocking findings to the author on the same pull request", async () => {
	const world = await published([
		reviewed(finding),
		reviewed(),
		reworked(correction),
		reviewed(),
		reviewed(),
	]);
	const { github, given } = world;
	const first = world.head();
	await world.settle("needs-rework");
	const work = world.nextWork();
	await work.decide();
	expect(work.outputs()).toMatchObject({ base: first, history: "0" });
	const { request } = work.request().runs[0];
	expect(request).toMatchObject({ against: world.base, canEdit: true });
	expect(request.prompt).toContain("1. major (blocking), src/a.ts:1");
	expect(request.instructions).toContain("Settle every blocking finding");
	await work.agent();
	await work.publish();
	const second = world.head();
	expect(github.commits.get(second)?.parents).toEqual([first]);
	expect(world.labels()).toEqual(["in-review"]);
	await world.settle();
	expect(given.slice(3)).toEqual([
		`typescript rework ${first}`,
		`reviewer review ${second}`,
		`security review ${second}`,
	]);
	expect(github.pulls.size).toBe(1);
	expect(world.labels()).toEqual(["ready-to-merge"]);
});

it("keeps the author when the ticket now names other work", async () => {
	const world = await published([
		reviewed(finding),
		reviewed(),
		reworked(correction),
	]);
	await world.settle("needs-rework");
	Object.assign(world.github.issues.get(7) ?? {}, {
		body: ticket.body.replace("a.ts", "a.css"),
	});
	await world.run(world.authorize());
	await world.settle("in-review");
	expect(world.given.at(-1)).toMatch(/^typescript rework/);
});

it("lets the author dispute a finding, and the reviewer look again", async () => {
	const world = await published([
		reviewed(finding),
		reviewed(),
		disputed(1),
		reviewed(),
	]);
	const { github, given, pull } = world;
	const head = world.head();
	await world.settle("needs-rework");
	await world.settle("in-review");
	expect(world.head()).toBe(head);
	const comment = github.comments.get(pull.number)?.at(-1)?.body;
	expect(comment).toContain("The ticket asks for 2");
	expect(comment).not.toContain("@owner");
	const work = world.nextWork();
	await work.decide();
	const { runs } = work.request();
	// The other reviewer found nothing, so its review still counts.
	expect(runs).toHaveLength(1);
	expect(runs[0].request.prompt).toContain("The ticket asks for 2");
	await work.agent();
	await work.publish();
	expect(given.slice(3)).toEqual([
		`typescript rework ${head}`,
		`reviewer review ${head}`,
	]);
	expect(github.checkRuns.at(-1)).toMatchObject({ conclusion: "success" });
	expect(world.labels()).toEqual(["ready-to-merge"]);
});

it("takes a dispute that nobody can settle to a human", async () => {
	const world = await published(
		[reviewed(finding), reviewed(), disputed(1), reviewed(finding)],
		{ ...reviewing, budgets: { maxDisagreementRounds: 1 } },
	);
	await world.settle();
	expect(world.labels()).toEqual(["ready-for-human"]);
	expect(world.github.comments.get(7)?.at(-1)?.body).toContain(
		"still disagree after 1 round",
	);
});

it("gives up on a change after the attempts a ticket has", async () => {
	const world = await published(
		[
			reviewed(finding),
			reviewed(),
			reworked(correction),
			reviewed(finding),
			reviewed(),
		],
		{ ...reviewing, budgets: { maxAttempts: 2 } },
	);
	await world.settle();
	expect(world.labels()).toEqual(["ready-for-human"]);
	expect(world.github.comments.get(7)?.at(-1)?.body).toContain(
		"used all its attempts",
	);
});

it("does not accept silence about a blocking finding", async () => {
	const world = await published([
		reviewed(finding, { ...finding, line: 2 }),
		reviewed(),
		disputed(1, 9),
		reworked(correction, { finding: 9, reason: "There is none." }),
	]);
	await world.settle("needs-rework");
	await world.run(world.nextWork());
	expect(world.labels()).toEqual(["needs-rework"]);
	await world.run(world.nextWork());
	expect(world.labels()).toEqual(["in-review"]);
	expect(world.github.comments.get(world.pull.number) ?? []).toEqual([]);
});
