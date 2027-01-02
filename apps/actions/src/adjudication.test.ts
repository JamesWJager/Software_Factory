import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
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
import {
	asked,
	audited,
	merging,
	migration,
	protect,
} from "../../../tests/support/merge-world.js";

// Each test starts many Git processes, which take longer on a busy machine.
vi.setConfig({ testTimeout: 30_000 });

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
type Decision = "upheld" | "dismissed" | "undecided";
/** What an uninvolved agent answers, in the order of the findings. */
const decided = (...decisions: Decision[]): FakeStep => ({
	output: {
		status: "adjudicated",
		summary: "I compared the ticket with the code.",
		decisions: decisions.map((decision, index) => ({
			finding: index + 1,
			decision,
			reason: "The ticket says that a is 2. See #3.",
		})),
	},
	usage,
});
const corrected = (): FakeStep => ({
	edit: { "src/a.ts": "export const a = 3;\n" },
	output: {
		status: "completed",
		title: "Correct a",
		description: "It is 3.",
		disputes: [],
	},
	usage,
});
const passed = [reviewed(), reviewed()];
/** The reviewer repeats what the author disputes, once. */
const standoff = [
	reviewed(finding),
	reviewed(),
	disputed(1),
	reviewed(finding),
];
const settling = {
	...reviewing,
	adjudication: true,
	budgets: { maxDisagreementRounds: 1 },
};

type World = Awaited<ReturnType<typeof published>>;
/** What the review App said last on the pull request. */
const told = ({ github, pull }: World) =>
	github.reviews.get(pull.number)?.at(-1)?.body;
/** Goes on until an agent gets this task, and prepares its run. */
async function until(world: World, task: string) {
	for (;;) {
		const work = world.nextWork();
		await work.decide();
		if (!work.outputs().request) continue;
		if (work.request().runs[0].request.task === task) return work;
		await work.agent();
		await work.publish();
	}
}
it("lets an agent that had no part in a change settle a disagreement", async () => {
	const world = await published([...standoff, decided("dismissed")], settling);
	const { github, given, pull } = world;
	const head = world.head();
	await world.settle();
	expect(given.at(-1)).toBe(`architect adjudicate ${head}`);
	expect(given).toHaveLength(6);
	expect(world.labels()).toEqual(["ready-to-merge"]);
	expect(world.checks("review").at(-1)).toMatchObject({
		conclusion: "success",
	});
	expect(world.checks("merge-eligibility").at(-1)).toMatchObject({
		conclusion: "success",
	});
	const comment = told(world);
	expect(comment).toContain(
		"**The Software Architect agent decided about a dispute: 1 finding not to fix.**",
	);
	expect(comment).toContain("The ticket says that a is 2.");
	// Words of an agent alert nobody.
	expect(comment).not.toMatch(/#3|@owner/);
	expect(github.reviews.get(pull.number)?.at(-1)).toMatchObject({
		commit_id: head,
		event: "COMMENT",
		user: { login: "factory-review[bot]" },
	});
	expect(world.checks("review").at(-1)?.output.summary).toContain(
		"**Software Architect**, who had no part in this change, decided about a dispute",
	);
	const { entries } = github.recorded("audit/7.json");
	expect(entries).toContainEqual(
		expect.objectContaining({
			type: "adjudicated",
			agent: "architect",
			revision: head,
			decisions: [
				expect.objectContaining({
					agent: "reviewer",
					path: "src/a.ts",
					line: 1,
					problem: finding.problem,
					decision: "dismissed",
					reason: "The ticket says that a is 2. See #3.",
				}),
			],
		}),
	);
});

it("gives that agent both sides, and nothing it could change", async () => {
	const world = await published([...standoff, decided("dismissed")], settling);
	const work = await until(world, "adjudicate");
	const { runs } = work.request();
	expect(runs).toHaveLength(1);
	const { request } = runs[0];
	expect(request).toMatchObject({
		agent: "architect",
		base: world.head(),
		against: world.base,
		canEdit: false,
	});
	expect(request.prompt).toContain("1. major (blocking), src/a.ts:1");
	expect(request.prompt).toContain("Evidence: The file says 2.");
	expect(request.prompt).toContain(
		"The author's answer: The ticket asks for 2",
	);
	expect(request.prompt).toContain("a is 2");
	expect(request.instructions).toContain(
		"You neither wrote the change nor reviewed it",
	);
});

it("leaves a disagreement to a person unless the project turns this on", async () => {
	const { adjudication: _, ...settings } = settling;
	for (const choice of [{}, { adjudication: false }]) {
		const world = await published(standoff, { ...settings, ...choice });
		await world.settle();
		expect(world.given).toHaveLength(5);
		expect(world.labels()).toEqual(["ready-for-human"]);
		expect(world.github.said(7).at(-1)).toContain(
			"A human has to take over: The lead agent and the reviewers still disagree after 1 round. The pull request has both sides",
		);
	}
});

it("returns what has to be corrected, and takes no further dispute about it", async () => {
	const world = await published(
		[...standoff, decided("upheld"), disputed(1), corrected(), ...passed],
		{ ...settling, budgets: { maxDisagreementRounds: 1, maxAttempts: 9 } },
	);
	await world.settle("needs-rework");
	await world.settle("in-review");
	await world.settle("needs-rework");
	expect(world.labels()).toEqual(["needs-rework"]);
	const work = world.nextWork();
	await work.decide();
	const { request } = work.request().runs[0];
	expect(request).toMatchObject({ agent: "typescript", task: "rework" });
	expect(request.prompt).toContain(
		"decided that this has to be corrected: The ticket says that a is 2.",
	);
	expect(request.instructions).toContain("You cannot dispute it again");
	const head = world.head();
	await work.agent();
	await work.publish();
	expect(world.github.said(7).at(-1)).toContain(
		"although an agent with no part in the change had decided that something has to be corrected",
	);
	await world.settle();
	expect(world.head()).not.toBe(head);
	expect(world.given.slice(6).map((run) => run.split(" ")[1])).toEqual([
		...["rework", "rework", "review", "review"],
	]);
	expect(world.labels()).toEqual(["ready-to-merge"]);
});

it("takes what nobody can settle to a person", async () => {
	const world = await published([...standoff, decided("undecided")], settling);
	await world.settle();
	expect(world.labels()).toEqual(["ready-for-human"]);
	expect(world.github.said(7).at(-1)).toContain(
		"An agent with no part in the change could not settle it either.",
	);
	expect(told(world)).toContain("**1. A person has to decide:** `src/a.ts:1`");
	expect(world.checks("merge-eligibility").at(-1)?.conclusion).not.toBe(
		"success",
	);
});

it("takes all of them to a person when one stays open", async () => {
	const other = { ...finding, line: 2, problem: "It has no comment." };
	const world = await published(
		[
			reviewed(finding, other),
			reviewed(),
			disputed(1, 2),
			reviewed(finding, other),
			decided("dismissed", "undecided"),
		],
		settling,
	);
	await world.settle();
	expect(world.labels()).toEqual(["ready-for-human"]);
	expect(told(world)).toContain("1 finding not to fix, 1 finding left to a");
});

it("asks nobody who wrote or reviewed the change, so a small team needs a person", async () => {
	const world = await published(standoff, {
		...settling,
		disabledAgents: [
			...["architect", "css", "database", "general", "nestjs", "nextjs"],
			...["qa", "react", "simplification"],
		],
	});
	await world.settle();
	expect(world.given).toHaveLength(5);
	expect(world.labels()).toEqual(["ready-for-human"]);
	expect(world.github.said(7).at(-1)).toContain(
		"Nobody else on the team can settle it",
	);
});

it("leaves what the security reviewer insists on to a person", async () => {
	const world = await published(
		[reviewed(), reviewed(finding), disputed(1), reviewed(finding)],
		settling,
	);
	await world.settle();
	expect(world.given).toHaveLength(5);
	expect(world.labels()).toEqual(["ready-for-human"]);
	expect(world.github.said(7).at(-1)).toContain(
		"only a person can decide about that",
	);
});

it("settles a dispute before the last attempt ends it", async () => {
	const settings = { ...settling, budgets: { maxAttempts: 2 } };
	const world = await published([...standoff, decided("dismissed")], settings);
	await world.settle();
	expect(world.labels()).toEqual(["ready-to-merge"]);

	// A decision could not save a change that needs another correction anyway.
	const other = { ...finding, path: "src/b.ts" };
	const lost = await published(
		[reviewed(finding), reviewed(), disputed(1), reviewed(finding, other)],
		settings,
	);
	await lost.settle();
	expect(lost.given).toHaveLength(5);
	expect(lost.labels()).toEqual(["ready-for-human"]);
});

it("records a decision while a required check fails, and merges nothing", async () => {
	const world = await published([...standoff, decided("dismissed")], {
		...settling,
		...merging,
		checks: { required: ["ci"] },
	});
	protect(world);
	const check = (conclusion: string) => {
		world.github.checksOf = () => [{ id: 5, name: "ci", conclusion }];
	};
	check("success");
	await world.tell("schedule");
	const work = await until(world, "adjudicate");
	await work.agent();
	check("failure");
	await work.publish();
	expect(world.github.recorded("audit/7.json").entries).toContainEqual(
		expect.objectContaining({ type: "adjudicated" }),
	);
	expect(told(world)).toContain("1 finding not to fix");
	expect(world.labels()).toEqual(["needs-rework"]);
	await world.tell("schedule").catch(() => {});
	expect(asked(world)).toEqual([]);
	expect(world.checks("merge-eligibility").at(-1)?.conclusion).toBe("failure");
});

it("merges what a decision cleared, and writes down who made it", async () => {
	const world = await published([...standoff, decided("dismissed")], {
		...settling,
		...merging,
	});
	protect(world);
	await world.settle();
	expect(asked(world)).toMatchObject([{ sha: world.head() }]);
	expect(audited(world, 7)[0]).toMatchObject({
		type: "merge-planned",
		adjudications: [{ agent: "architect" }],
	});
});

it("still needs a person's approval of a protected change", async () => {
	const world = await published(
		[
			reviewed(finding),
			...[reviewed(), reviewed()],
			disputed(1),
			reviewed(finding),
			decided("dismissed"),
		],
		settling,
		migration,
	);
	await world.settle();
	expect(world.labels()).toEqual(["needs-approval"]);
	expect(world.checks("merge-eligibility").at(-1)).toMatchObject({
		conclusion: "action_required",
	});
});

it("counts toward the limits of the ticket and the month", async () => {
	const world = await published([...standoff, decided("dismissed")], settling);
	await world.settle();
	expect(
		world.github
			.recorded("ledger.json")
			.ledger.runs.map(({ agent }: { agent: string }) => agent),
	).toContain("architect");
	expect(world.github.comments.get(7)?.map(({ body }) => body)).toContainEqual(
		expect.stringContaining("$0.60"),
	);

	// The five runs before it cost $0.50.
	const limited = await published(standoff, {
		...settling,
		budgets: { ...settling.budgets, maxCostPerTicket: 0.5 },
	});
	await limited.settle();
	expect(limited.labels()).toEqual(["ready-for-human"]);
	expect(limited.github.said(7).at(-1)).toContain("maxCostPerTicket");

	const waiting = await published(standoff, {
		...settling,
		budgets: { ...settling.budgets, maxMonthlyAiCost: 0.5 },
	});
	await waiting.settle();
	expect(waiting.given).toHaveLength(5);
	expect(waiting.labels()).toEqual(["in-review"]);
	expect(waiting.github.said(7).at(-1)).toContain("maxMonthlyAiCost");
});

it("waits while reviews are turned off", async () => {
	const world = await published([...standoff, decided("dismissed")], settling);
	// Both sides have had their say.
	while (world.given.length < 5) await world.run(world.nextWork());
	const work = world.nextWork();
	world.github.variables.put("REVIEW_ENABLED", "false");
	await world.run(work);
	expect(world.given).toHaveLength(5);
	expect(world.labels()).toEqual(["in-review"]);
	world.github.variables.put("REVIEW_ENABLED", "true");
	await world.tell("workflow_dispatch");
	await world.settle();
	expect(world.labels()).toEqual(["ready-to-merge"]);
});

it("does not count an answer that leaves a finding out", async () => {
	const nonsense: FakeStep = {
		output: {
			status: "adjudicated",
			summary: "x",
			decisions: [
				{ finding: 1, decision: "dismissed", reason: "It is fine." },
				{ finding: 1, decision: "upheld", reason: "It is not." },
			],
		},
		usage,
	};
	const world = await published(
		[...standoff, nonsense, { fail: "outage" }, decided("dismissed")],
		settling,
	);
	await world.settle();
	expect(world.given).toHaveLength(8);
	expect(world.labels()).toEqual(["ready-to-merge"]);

	const hopeless = await published(
		[...standoff, nonsense, nonsense, nonsense],
		settling,
	);
	await hopeless.settle();
	expect(hopeless.labels()).toEqual(["ready-for-human"]);
	expect(hopeless.github.said(7).at(-1)).toContain(
		"3 attempts to settle a dispute in a row by architect ended without a result",
	);
});

it("takes the next dispute on a ticket to a person", async () => {
	const world = await published(
		[
			...standoff,
			decided("upheld"),
			reviewed(finding),
			reviewed(),
			disputed(1),
			reviewed(finding),
		].toSpliced(5, 0, corrected()),
		{ ...settling, budgets: { maxDisagreementRounds: 1, maxAttempts: 9 } },
	);
	await world.settle();
	expect(world.given.filter((run) => run.includes("adjudicate"))).toHaveLength(
		1,
	);
	expect(world.labels()).toEqual(["ready-for-human"]);
	expect(world.github.said(7).at(-1)).toContain("disagree again");
});

it("decides about one commit, and tells the reviewers of the next one", async () => {
	const world = await published(
		[...standoff, decided("dismissed"), reviewed(finding), reviewed()],
		settling,
	);
	await world.settle();
	expect(world.labels()).toEqual(["ready-to-merge"]);
	world.push();
	await world.tell("schedule");
	const work = world.nextWork();
	await work.decide();
	const [first] = work.request().runs;
	expect(first.request).toMatchObject({ task: "review", agent: "reviewer" });
	expect(first.request.prompt).toContain(
		"Decision: Nothing has to be corrected, because: The ticket says that a is 2.",
	);
	expect(first.request.instructions).toContain("Do not report that finding");
	await work.agent();
	await work.publish();
	// Its finding about the new commit blocks like any other.
	expect(world.labels()).toEqual(["needs-rework"]);
});

it("no longer counts a decision once the project turns this off", async () => {
	const world = await published([...standoff, decided("dismissed")], settling);
	await world.settle();
	const path = join(world.checkout, ".factory/config.yml");
	writeFileSync(
		path,
		readFileSync(path, "utf8").replace("adjudication: true\n", ""),
	);
	await world.tell("schedule");
	await world.settle("needs-rework");
	expect(world.labels()).toEqual(["needs-rework"]);
	expect(world.checks("merge-eligibility").at(-1)?.conclusion).toBe("failure");
	expect(world.checks("review").at(-1)?.conclusion).toBe("failure");
});

it("says what was decided once, also when publishing is repeated", async () => {
	const world = await published([...standoff, decided("dismissed")], settling);
	const work = await until(world, "adjudicate");
	await work.agent();
	world.github.breakNext("POST", `/pulls/${world.pull.number}/reviews`);
	await expect(work.publish()).rejects.toThrow();
	await work.publish();
	expect(
		world.github.reviews
			.get(world.pull.number)
			?.filter(({ body }) => body.includes("decided about a dispute")),
	).toHaveLength(1);
	expect(world.labels()).toEqual(["ready-to-merge"]);
});

/** The author corrects something, and disputes only one finding. */
const partly = (...findings: number[]): FakeStep => ({
	edit: { "src/a.ts": "export const a = 4;\n" },
	output: {
		status: "completed",
		title: "Correct a",
		description: "It is 4.",
		disputes: findings.map((number) => ({
			finding: number,
			reason: "The ticket asks for 2.",
		})),
	},
	usage,
});
const other = { ...finding, line: 2, problem: "It loses an entry." };
const patient = {
	...settling,
	budgets: { maxDisagreementRounds: 1, maxAttempts: 9 },
};

it("asks only about what the author disputed, and the rest still blocks", async () => {
	const world = await published(
		[
			reviewed(finding, other),
			reviewed(),
			partly(1),
			reviewed(finding, other),
			reviewed(),
			decided("dismissed"),
		],
		patient,
	);
	const work = await until(world, "adjudicate");
	const { prompt } = work.request().runs[0].request;
	expect(prompt).toContain("1. major (blocking), src/a.ts:1");
	expect(prompt).not.toContain("It loses an entry.");
	await work.agent();
	await work.publish();
	expect(world.labels()).toEqual(["needs-rework"]);
	const rework = world.nextWork();
	await rework.decide();
	const [next] = rework.request().runs;
	expect(next.request.prompt).toContain("1. major (blocking), src/a.ts:2");
	expect(next.request.prompt).not.toContain("2. major");
});

it("gives nobody else a new finding that the author never answered", async () => {
	const world = await published(
		[reviewed(finding), reviewed(), disputed(1), reviewed(other)],
		settling,
	);
	await world.settle();
	expect(world.given).toHaveLength(5);
	expect(world.labels()).toEqual(["ready-for-human"]);
});

it("leaves a critical finding to a person", async () => {
	const critical = { ...finding, severity: "critical" };
	const world = await published(
		[reviewed(critical), reviewed(), disputed(1), reviewed(critical)],
		settling,
	);
	await world.settle();
	expect(world.given).toHaveLength(5);
	expect(world.labels()).toEqual(["ready-for-human"]);
	expect(world.github.said(7).at(-1)).toContain("about a critical finding");
});

it("forgets a decision that went by other words of the ticket", async () => {
	const world = await published(
		[...standoff, decided("dismissed"), ...passed],
		settling,
	);
	await world.settle();
	Object.assign(world.github.issues.get(7) ?? {}, {
		body: ticket.body.replace("a is 2", "a is 3"),
	});
	await world.run(world.authorize());
	await world.settle("in-review");
	const work = world.nextWork();
	await work.decide();
	const { prompt } = work.request().runs[0].request;
	expect(prompt).toContain("a is 3");
	expect(prompt).not.toContain("Nothing has to be corrected");
	await work.agent();
	await work.publish();
	expect(world.checks("review").at(-1)?.output).not.toMatchObject({
		summary: expect.stringContaining("decided about a dispute"),
	});
});

it("keeps a decision while the author disputes something else", async () => {
	const world = await published(
		[
			reviewed(finding),
			reviewed(),
			disputed(1),
			reviewed(finding, other),
			decided("dismissed"),
			disputed(1),
			reviewed(finding),
		],
		patient,
	);
	await world.settle();
	expect(world.given.at(-1)).toContain("reviewer review");
	expect(world.labels()).toEqual(["ready-to-merge"]);
});

it("corrects a failed check first, and settles the dispute after that", async () => {
	const world = await published([...standoff, partly(), ...passed], patient);
	while (world.given.length < 5) await world.run(world.nextWork());
	world.github.checksOf = () => [{ id: 5, name: "ci", conclusion: "failure" }];
	await world.settle("needs-rework");
	expect(world.given).toHaveLength(5);
	expect(world.labels()).toEqual(["needs-rework"]);
	world.github.checksOf = () => [{ id: 6, name: "ci", conclusion: "success" }];
	await world.settle();
	expect(world.labels()).toEqual(["ready-to-merge"]);
});

it("does not say that an agent settled what a reviewer withdrew", async () => {
	const world = await published(
		[...standoff, decided("undecided"), disputed(1), reviewed()],
		{ ...patient, ...merging },
	);
	protect(world);
	await world.settle();
	expect(world.labels()).toEqual(["ready-for-human"]);
	await world.run(world.authorize());
	await world.settle();
	const [planned] = audited(world, 7);
	expect(planned).toMatchObject({ type: "merge-planned" });
	expect(planned).not.toHaveProperty("adjudications");
});

it("takes an open decision to a person, also when a check fails meanwhile", async () => {
	const world = await published([...standoff, decided("undecided")], patient);
	const work = await until(world, "adjudicate");
	await work.agent();
	world.github.checksOf = () => [{ id: 5, name: "ci", conclusion: "failure" }];
	await work.publish();
	await world.settle();
	expect(world.labels()).toEqual(["ready-for-human"]);
	expect(world.github.said(7).at(-1)).toContain("could not settle it either");
});

it("does not take another finding on the same line for the disputed one", async () => {
	const beside = { ...finding, problem: "It loses an entry." };
	const world = await published(
		[
			reviewed(finding, beside),
			reviewed(),
			partly(1),
			reviewed(finding, beside),
			reviewed(),
			decided("dismissed"),
		],
		patient,
	);
	const work = await until(world, "adjudicate");
	expect(work.request().runs[0].request.prompt).not.toContain(
		"It loses an entry.",
	);
	await work.agent();
	await work.publish();
	expect(world.labels()).toEqual(["needs-rework"]);
});

it("recognizes a finding that the reviewer words differently on the same commit", async () => {
	const world = await published(
		[
			reviewed(finding),
			reviewed(),
			disputed(1),
			reviewed({ ...finding, problem: "It still says 2." }),
			decided("dismissed"),
		],
		settling,
	);
	await world.settle();
	expect(world.labels()).toEqual(["ready-to-merge"]);
});

it("decides once, also when somebody pushes before the decision counts", async () => {
	const world = await published(
		[
			...standoff,
			decided("dismissed"),
			reviewed(finding),
			reviewed(),
			disputed(1),
			reviewed(finding),
		],
		patient,
	);
	const work = await until(world, "adjudicate");
	await work.agent();
	world.push();
	await work.publish();
	await world.settle();
	expect(world.labels()).toEqual(["ready-for-human"]);
	expect(world.github.said(7).at(-1)).toContain("disagree again");
});

it("may be asked again after a person had the ticket", async () => {
	const world = await published(
		[
			...standoff,
			decided("undecided"),
			corrected(),
			reviewed(finding),
			reviewed(),
			disputed(1),
			reviewed(finding),
			decided("dismissed"),
		],
		patient,
	);
	await world.settle();
	expect(world.labels()).toEqual(["ready-for-human"]);
	await world.run(world.authorize());
	await world.settle();
	expect(world.labels()).toEqual(["ready-to-merge"]);
});

it("gives both sides all their rounds again after a person had the ticket", async () => {
	const again = [disputed(1), reviewed(finding)];
	const world = await published(
		[
			...standoff,
			...again,
			decided("undecided"),
			...again,
			corrected(),
			...passed,
		],
		{ ...settling, budgets: { maxDisagreementRounds: 2, maxAttempts: 9 } },
	);
	await world.settle();
	expect(world.labels()).toEqual(["ready-for-human"]);
	await world.run(world.authorize());
	await world.settle();
	expect(world.labels()).toEqual(["ready-to-merge"]);
});
