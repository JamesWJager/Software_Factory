import { expect, it, vi } from "vitest";
import type { FakeStep } from "../../../packages/execution/src/index.js";
import {
	finding,
	published,
	reviewed,
	reviewing,
	setup,
	ticket,
	usage,
	works,
} from "../../../tests/support/factory-world.js";

// Each test starts many Git processes, which take longer on a busy machine.
vi.setConfig({ testTimeout: 30_000 });

it("has agents who did not write a change review its exact commit", async () => {
	const world = await published([reviewed(), reviewed()]);
	const { github, pull, given } = world;
	const head = world.head();
	const work = world.nextWork();
	await work.decide();
	expect(work.outputs()).toMatchObject({ base: head, history: "0" });
	const [first] = work.request().runs;
	expect(first.request).toMatchObject({
		task: "review",
		agent: "reviewer",
		base: head,
		against: world.base,
		canEdit: false,
	});
	expect(first.request.prompt).toContain("Fix a");
	await work.agent();
	await work.publish();
	expect(given).toEqual([
		`typescript implement ${world.base}`,
		`reviewer review ${head}`,
		`security review ${head}`,
	]);
	const comments = github.reviews.get(pull.number) ?? [];
	expect(comments).toHaveLength(2);
	expect(comments[0]).toMatchObject({
		commit_id: head,
		event: "COMMENT",
		user: { login: "factory-review[bot]" },
		body: expect.stringContaining(
			"**The Code Reviewer agent found nothing to fix.**",
		),
	});
	expect(world.checks("review")).toMatchObject([
		{ name: "Factory / review", head_sha: head, conclusion: "success" },
	]);
	expect(world.labels()).toEqual(["ready-to-merge"]);
});

it("returns a change with a blocking finding and shows it on the pull request", async () => {
	const minor = { ...finding, severity: "minor" };
	const world = await published([reviewed(minor), reviewed(finding)]);
	await world.settle("needs-rework");
	expect(world.labels()).toEqual(["needs-rework"]);
	expect(world.checks("review")).toMatchObject([
		{
			conclusion: "failure",
			output: {
				title: "1 problem to fix before merging",
				summary: expect.stringContaining(
					"- **Security Engineer** found 1 problem to fix before merging (reviews every change)",
				),
			},
		},
	]);
	const body = world.github.reviews.get(world.pull.number)?.[1]?.body ?? "";
	expect(body).toContain("**1. To fix (major)** in `src/a.ts:1`");
	expect(body).toContain("**What should happen:** It says 3.");
	// Words of an agent alert nobody.
	expect(body).not.toMatch(/#3|@owner/);
});

it("keeps what reviewers found when GitHub does not show the ticket", async () => {
	const world = await published([reviewed(), reviewed()]);
	const work = world.nextWork();
	await work.decide();
	await work.agent();
	world.github.refuse("GET", "/issues/7", () => ({
		status: 410,
		headers: {},
		body: { message: "This issue was deleted" },
	}));
	await expect(work.publish()).rejects.toThrow();
	expect(world.records(7).reviews).toHaveLength(2);
	for (const review of world.records(7).reviews)
		expect(review).toHaveProperty("result");
});

it("lets minor findings pass", async () => {
	const minor = { ...finding, severity: "minor" };
	const world = await published([reviewed(minor), reviewed()]);
	await world.settle("needs-rework");
	expect(world.labels()).toEqual(["ready-to-merge"]);
});

it("does not count a review once there is a newer commit", async () => {
	const world = await published([
		reviewed(),
		reviewed(),
		reviewed(),
		reviewed(finding),
	]);
	const work = world.nextWork();
	await work.decide();
	await work.agent();
	const old = world.head();
	const head = world.push();
	await work.publish();
	expect(world.labels()).toEqual(["in-review"]);
	expect(world.checks("review")).toEqual([]);
	await world.settle("needs-rework");
	expect(world.given.slice(1)).toEqual([
		`reviewer review ${old}`,
		`security review ${old}`,
		`reviewer review ${head}`,
		`security review ${head}`,
	]);
	expect(world.checks("review")).toMatchObject([
		{ head_sha: head, conclusion: "failure" },
	]);
	expect(world.labels()).toEqual(["needs-rework"]);
});

it("repeats only the review that came to nothing", async () => {
	const world = await published([reviewed(), { fail: "outage" }, reviewed()]);
	await world.settle("needs-rework");
	expect(world.given.map((line) => line.split(" ")[0])).toEqual([
		"typescript",
		"reviewer",
		"security",
		"security",
	]);
	expect(world.labels()).toEqual(["ready-to-merge"]);
});

it("calls a human when reviews keep coming to nothing", async () => {
	const world = await published([
		reviewed(),
		{ output: "fine", usage },
		{ fail: "crash" },
		{ output: "fine", usage },
	]);
	await world.settle();
	expect(world.labels()).toEqual(["ready-for-human"]);
	expect(world.github.comments.get(7)?.at(-1)?.body).toContain(
		"3 reviews in a row",
	);
});

it("reviews one after the other when the project allows no more", async () => {
	const world = await published([reviewed(), reviewed()], {
		...reviewing,
		budgets: { maxConcurrentReviewers: 1, maxTokensPerTicket: 1_000 },
	});
	const work = world.nextWork();
	await world.run(work);
	expect(JSON.parse(work.outputs().runs ?? "")).toEqual([0]);
	await world.settle();
	expect(world.labels()).toEqual(["ready-to-merge"]);
});

it("asks for a human's approval of a protected change", async () => {
	const world = setup(
		[{ ...works, edit: { "package.json": "{}\n" } }, reviewed(), reviewed()],
		reviewing,
	);
	world.github.addIssue(7, ticket);
	await world.run(world.authorize());
	await world.settle();
	expect(world.labels()).toEqual(["needs-approval"]);
	const [pull] = [...world.github.pulls.values()];
	const comment = world.github.comments.get(7)?.at(-1)?.body;
	expect(comment).toContain(`Pull request ${pull?.number} passed its reviews`);
	expect(comment).toContain(`commit ${pull?.head.sha}`);
});

it.each([
	["the review App cannot comment", "POST", "reviews"],
	["the check cannot be written", "POST", "check-runs"],
	["the ticket's records cannot be read", "GET", "git/ref/factory/state"],
])("finishes a review that was interrupted because %s", async (_case, method, path) => {
	const world = await published([reviewed(), reviewed()]);
	const work = world.nextWork();
	await work.decide();
	await work.agent();
	const { github, pull } = world;
	const place =
		path === "reviews" ? `/pulls/${pull.number}/reviews` : `/${path}`;
	if (method === "POST") github.breakNext(method, place);
	else
		github.failures.push(
			...Array.from({ length: 4 }, () => () => Error("socket hang up")),
		);
	await expect(work.publish()).rejects.toThrow();
	await work.publish();
	await world.settle();
	expect(world.labels()).toEqual(["ready-to-merge"]);
	expect(github.reviews.get(pull.number)).toHaveLength(2);
	expect(world.checks("review")).toHaveLength(1);
});

it("reviews again when the approved words changed meanwhile", async () => {
	const world = await published([
		reviewed(),
		reviewed(),
		reviewed(finding),
		reviewed(),
	]);
	const work = world.nextWork();
	await work.decide();
	await work.agent();
	const issue = world.github.issues.get(7);
	Object.assign(issue ?? {}, { body: `${ticket.body}\n- [ ] And b is 3` });
	await world.run(world.authorize());
	await work.publish();
	expect(world.labels()).toEqual(["in-review"]);
	expect(world.checks("review")).toEqual([]);
	await world.settle("needs-rework");
	expect(world.labels()).toEqual(["needs-rework"]);
});

it("uses a review again when its commit comes back", async () => {
	const world = await published([
		reviewed(),
		reviewed(),
		reviewed(finding),
		reviewed(),
	]);
	const { github } = world;
	const first = world.head();
	await world.settle("needs-rework");
	const event = { pull_request: { head: { ref: "factory/ticket-7" } } };
	world.push();
	await world.run(world.workflow("pull_request_target", event));
	await world.settle("needs-rework");
	expect(world.labels()).toEqual(["needs-rework"]);
	github.refs.set("refs/heads/factory/ticket-7", first);
	await world.run(world.workflow("pull_request_target", event));
	await world.settle("needs-rework");
	expect(world.labels()).toEqual(["ready-to-merge"]);
	expect(world.given).toHaveLength(5);
});

it("shows findings even if another review never ends", async () => {
	const world = await published([
		reviewed({ ...finding, severity: "critical" }),
		{ fail: "outage" },
		{ fail: "outage" },
		{ fail: "outage" },
		reviewed(),
	]);
	await world.settle();
	expect(world.labels()).toEqual(["ready-for-human"]);
	expect(world.github.reviews.get(world.pull.number)?.[0]?.body).toContain(
		"critical",
	);
	// Handed back, the missing review comes first.
	await world.run(world.authorize());
	await world.settle("needs-rework");
	expect(world.given.at(-1)).toBe(`security review ${world.head()}`);
	expect(world.labels()).toEqual(["needs-rework"]);
});

it("puts what blocks first and says what it left out", async () => {
	const long = {
		...finding,
		severity: "suggestion",
		evidence: "x".repeat(4_000),
	};
	const world = await published([
		reviewed(...Array(20).fill(long), { ...finding, severity: "critical" }),
		reviewed(),
	]);
	await world.settle();
	const body = world.github.reviews.get(world.pull.number)?.[0]?.body ?? "";
	expect(body).toContain("**1. To fix (critical)**");
	expect(body).toMatch(/\d+ more findings/);
	expect(body.length).toBeLessThan(65_000);
});

it("does not review a pull request that was closed", async () => {
	const world = await published([]);
	Object.assign(world.pull, { state: "closed" });
	await world.settle();
	expect(world.given).toHaveLength(1);
	expect(world.labels()).toEqual(["ready-for-human"]);
});

it("chooses reviewers by what the change really contains", async () => {
	const edit = { ...works.edit, "db/report.sql": "select 1;\n" };
	const world = await published(Array(3).fill(reviewed()), reviewing, {
		...works,
		edit,
	});
	await world.settle();
	const head = world.head();
	expect(world.given.slice(1)).toEqual([
		`reviewer review ${head}`,
		`security review ${head}`,
		`database review ${head}`,
	]);
	expect(world.checks("review")[0]?.output.summary).toMatch(
		/\*\*Database Engineer\*\* found nothing to fix \(database files changed/,
	);
	expect(world.labels()).toEqual(["ready-to-merge"]);
});

it("asks a human when nobody else has the expertise a change needs", async () => {
	const world = await published(Array(3).fill(reviewed()), reviewing, {
		...works,
		edit: { "src/a.ts": "export const a = 2;\n".repeat(600) },
	});
	await world.settle();
	expect(world.checks("review")[0]?.output.summary).toContain(
		"Nobody else on the team knows about **typescript**",
	);
	expect(world.labels()).toEqual(["needs-approval"]);
});

it("repeats reviews after one outage, however many were running", async () => {
	const edit = { ...works.edit, "db/report.sql": "select 1;\n" };
	const outage: FakeStep = { fail: "outage" };
	const world = await published(
		[outage, outage, outage, ...Array(3).fill(reviewed())],
		reviewing,
		{ ...works, edit },
	);
	await world.settle();
	expect(world.labels()).toEqual(["ready-to-merge"]);
});

it("asks a human when a pull request changes nothing any more", async () => {
	const world = await published([]);
	const { github, head, base } = world;
	const start = github.commits.get(base);
	if (!start) throw Error("The first commit is missing");
	const reverted = "d".repeat(40);
	github.commits.set(reverted, { ...start, sha: reverted, parents: [head()] });
	github.refs.set("refs/heads/factory/ticket-7", reverted);
	await world.settle();
	await world.run(
		world.workflow("pull_request_target", {
			pull_request: { head: { ref: "factory/ticket-7" } },
		}),
	);
	await world.settle();
	expect(world.labels()).toEqual(["ready-for-human"]);
});
