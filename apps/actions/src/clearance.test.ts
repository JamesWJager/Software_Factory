import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { proposed } from "../../../tests/support/clearance-world.js";
import {
	finding,
	published,
	reviewed,
	reviewing,
} from "../../../tests/support/factory-world.js";

// Setup starts Git processes, which take longer on a busy machine.
vi.setConfig({ testTimeout: 30_000 });

it("lets a person's pull request through once an admin adds the label", async () => {
	const world = await proposed();
	expect(world.gate()).toBeUndefined();
	await world.label("owner");
	expect(world.gate()).toMatchObject({
		head_sha: world.head(),
		conclusion: "success",
		output: {
			title: "owner let this through without a factory review",
			summary: expect.stringContaining("The factory did not review"),
		},
	});
	expect(world.labels()).toEqual(["skip-factory-review"]);
	expect(world.pull.merged).toBe(false);
});

type World = Awaited<ReturnType<typeof proposed>>;
const passes = (world: World, sha?: string) =>
	world.gate(sha)?.conclusion === "success";
/** The factory refused the label: nothing passes, and a comment says why. */
function expectRefusal(world: World, reason: string, about = world.pull) {
	expect(passes(world)).toBe(false);
	expect(world.labels(about)).toEqual([]);
	expect(world.comments(about.number)).toEqual([
		expect.stringContaining(reason),
	]);
}
/** The factory looks again after some time, as it does every hour. */
async function afterHours(world: World, hours: number, event = "schedule") {
	vi.useFakeTimers({
		toFake: ["Date"],
		now: world.github.now.getTime() + hours * 3_600_000,
	});
	try {
		await world.tell(event);
	} finally {
		vi.useRealTimers();
	}
}

const claude = { id: 1236702, slug: "claude" };
it.each<[string, Parameters<World["label"]>]>([
	["a person with write access", ["writer"]],
	["a maintainer", ["maintainer"]],
	["a person who may only sort issues", ["triager"]],
	["a stranger", ["stranger"]],
	["a bot", [{ login: "robot[bot]", type: "Bot" }]],
	[
		"the App that publishes the factory's work",
		[{ login: "factory-engineering[bot]", type: "Bot" }],
	],
	["an App that acts for an admin", ["owner", { viaApp: claude }]],
])("takes no label from %s", async (_who, labeling) => {
	const world = await proposed({
		...reviewing,
		// It may approve tickets for the owner, and that is all.
		authorization: { viaApps: [claude.id] },
	});
	const { permissions } = world.github;
	permissions.set("writer", "write");
	permissions.set("maintainer", "maintain");
	permissions.set("triager", "triage");
	// GitHub can give a bot any role.
	permissions.set("robot[bot]", "admin");
	permissions.set("factory-engineering[bot]", "admin");
	await world.label(...labeling);
	expectRefusal(world, "Only an admin of this repository");
	await world.tell("schedule");
	expect(world.comments()).toHaveLength(1);
});

it("never works on a pull request of the factory", async () => {
	const factory = await published([reviewed(finding), reviewed()]);
	const world = await proposed(reviewing, factory);
	await world.label("owner", { about: factory.pull });
	expect(passes(world, factory.head())).toBe(false);
	expect(world.labels(factory.pull)).toEqual([]);
	expect(world.comments(factory.pull.number)).toEqual([
		expect.stringContaining("the factory opened"),
	]);
	await factory.settle("needs-rework");
	expect(world.gate(factory.head())?.conclusion).toBe("failure");

	// Nor through another pull request with the same commit.
	world.github.refs.set("refs/heads/feature", factory.head());
	world.later();
	await world.label("owner");
	expect(passes(world)).toBe(false);
	expect(world.labels()).toEqual([]);
	expect(world.comments()).toHaveLength(1);
});

it("takes a clearance back when the factory gets the same commit", async () => {
	const factory = await published([reviewed(), reviewed()]);
	const world = await proposed(reviewing, factory);
	await world.push("feature", factory.head());
	await world.label("owner");
	expect(passes(world)).toBe(true);
	world.github.refs.set("refs/heads/factory/ticket-7", world.head());
	await world.report("synchronize", factory.pull);
	expect(passes(world)).toBe(false);
	expect(world.labels()).toEqual([]);
});

it("covers one commit, so a new one needs the label again", async () => {
	const world = await proposed();
	await world.label("owner");
	const first = world.head();
	await world.pushed();
	expect(world.gate()).toBeUndefined();
	expectRefusal(world, "add the label again");
	expect(passes(world, first)).toBe(true);
	await world.label("owner");
	expect(passes(world)).toBe(true);
});

it("does not cover an older commit that somebody puts in its place", async () => {
	const world = await proposed();
	// It was on GitHub long before the label, on a branch of its own.
	const hidden = world.push("elsewhere", world.head());
	await world.label("owner");
	world.github.refs.set("refs/heads/feature", hidden);
	await world.tell("schedule");
	expect(world.gate(hidden)).toBeUndefined();
	await afterHours(world, 2);
	expect(world.gate(hidden)).toBeUndefined();
	expect(world.labels()).toEqual([]);
});

it("does not take an old event for a new label", async () => {
	const world = await proposed();
	const first = world.head();
	// Somebody else added it to the first commit, and that run never worked.
	const old = world.labeling("owner");
	world.github.label(
		world.pull.number,
		"skip-factory-review",
		"owner",
		"unlabeled",
	);
	const second = world.push();
	await world.label("owner");
	expect(passes(world, second)).toBe(true);
	world.github.refs.set("refs/heads/feature", first);
	await world.run(old.again());
	await world.tell("schedule");
	expect(world.gate(first)).toBeUndefined();
});

it("does not take the event of one person for the label of another", async () => {
	const world = await proposed();
	world.github.permissions.set("triager", "triage");
	const old = world.labeling("triager");
	world.github.label(world.pull.number, "skip-factory-review", "owner");
	await world.run(old);
	expect(passes(world)).toBe(false);
});

it("does not count a label that came before the commit", async () => {
	const world = await proposed();
	const event = world.labeling("owner");
	// GitHub can describe the pull request a moment after the label.
	const pushed = world.push();
	const late = JSON.parse(
		readFileSync(join(event.machine, "event.json"), "utf8"),
	);
	late.pull_request.head.sha = pushed;
	late.pull_request.updated_at = world.github.now.toISOString();
	await world.tell("pull_request_target", late);
	expect(world.gate(pushed)).toBeUndefined();
	expect(world.labels()).toEqual([]);
});

it("asks for the label again when GitHub never reported it", async () => {
	const world = await proposed();
	world.labeling("owner");
	await world.tell("schedule");
	// The run for the label may still be on its way.
	expect(world.labels()).toEqual(["skip-factory-review"]);
	expect(world.gate()).toBeUndefined();
	await afterHours(world, 2);
	expect(world.gate()).toBeUndefined();
	expectRefusal(world, "add the label again");
});

it("only works for the branch that the merge rule protects", async () => {
	const world = await proposed();
	world.pull.base.ref = "release";
	await world.label("owner");
	expectRefusal(world, "default branch");
});

it("does not get past a rule that an admin of the repository cannot change", async () => {
	const world = await proposed();
	const rule = (source: string, context = "Factory / merge-eligibility") => ({
		type: "required_status_checks",
		ruleset_source_type: source,
		parameters: { required_status_checks: [{ context }] },
	});
	world.github.branchRules = [
		rule("Repository"),
		rule("Organization", "lint"),
		{ type: "deletion", ruleset_source_type: "Organization" },
	];
	await world.label("owner");
	expect(passes(world)).toBe(true);
	world.github.branchRules.push(rule("Organization"));
	await world.tell("schedule");
	expectRefusal(world, "outside this repository");
});

const ended = {
	workflow_run: { head_branch: "feature" },
	repository: { default_branch: "main" },
};
it("still needs the project's own checks to pass", async () => {
	const world = await proposed();
	world.github.checksOf = () => [{ name: "ci", status: "in_progress" }];
	await world.label("owner");
	expect(world.gate()).toMatchObject({
		conclusion: "action_required",
		output: { title: "Waiting for the project's checks" },
	});
	world.github.checksOf = () => [{ name: "ci", conclusion: "failure" }];
	await world.tell("workflow_run", ended);
	expect(world.gate()).toMatchObject({
		conclusion: "failure",
		output: { summary: expect.stringContaining("ci") },
	});
	// The same commit can pass when the check runs again.
	world.github.checksOf = () => [{ name: "ci" }];
	await world.tell("workflow_run", ended);
	expect(passes(world)).toBe(true);
	world.github.checksOf = () => [{ name: "ci", conclusion: "failure" }];
	await world.tell("schedule");
	expect(passes(world)).toBe(false);
	expect(world.labels()).toEqual(["skip-factory-review"]);
});

it("waits for checks that the project requires and for workflows that GitHub holds back", async () => {
	const required = await proposed({
		...reviewing,
		checks: { required: ["ci", "e2e"] },
	});
	await required.label("owner");
	expect(required.gate()).toMatchObject({
		conclusion: "action_required",
		output: { summary: expect.stringContaining("e2e") },
	});

	// GitHub asks before it runs workflows for somebody new.
	const fork = await proposed();
	fork.github.checksOf = () => [];
	fork.github.heldBack.add(fork.head());
	await fork.label("owner");
	expect(fork.gate()).toMatchObject({
		conclusion: "action_required",
		output: { summary: expect.stringContaining("approve") },
	});
});

it("says so when the project ran no checks or skipped a required one", async () => {
	const world = await proposed();
	world.github.checksOf = () => [];
	await world.label("owner");
	expect(world.gate()).toMatchObject({
		conclusion: "success",
		output: { summary: expect.stringContaining("ran no checks") },
	});
	const skipped = await proposed({
		...reviewing,
		checks: { required: ["e2e"] },
	});
	skipped.github.checksOf = () => [
		{ name: "ci" },
		{ name: "e2e", conclusion: "skipped" },
	];
	await skipped.label("owner");
	expect(skipped.gate()).toMatchObject({
		conclusion: "success",
		output: { summary: expect.stringContaining("e2e") },
	});
});

it("takes the clearance back with the label", async () => {
	const world = await proposed();
	await world.label("owner");
	await world.label("owner", { action: "unlabeled" });
	expect(world.gate()).toMatchObject({
		conclusion: "failure",
		output: { title: "No longer let through" },
	});
	// Nobody reported it this time.
	await world.label("owner");
	expect(passes(world)).toBe(true);
	world.labeling("owner", { action: "unlabeled" });
	await world.tell("schedule");
	expect(passes(world)).toBe(false);
});

it("takes it back when somebody removes the label at the same moment", async () => {
	const world = await proposed();
	world.github.beforeNext("POST", "/check-runs", async () => {
		await world.label("owner", { action: "unlabeled" });
	});
	await world.label("owner");
	expect(passes(world)).toBe(false);
});

it("takes it back when the pull request is closed or its admin is none any more", async () => {
	const closed = await proposed();
	await closed.label("owner");
	closed.pull.state = "closed";
	await closed.report("closed");
	expect(passes(closed)).toBe(false);
	// Another one with this commit gets nothing from it.
	closed.pull.state = "open";
	await closed.tell("schedule");
	expectRefusal(closed, "add the label again");

	const world = await proposed();
	await world.label("owner");
	world.github.permissions.set("owner", "write");
	await world.tell("schedule");
	expectRefusal(world, "Only an admin");
});

it("does not leave a clearance behind for another pull request", async () => {
	const world = await proposed();
	await world.label("owner");
	world.pull.state = "closed";
	world.github.refs.set("refs/heads/other", world.head());
	world.open(51, "other");
	// GitHub did not report that the first one was closed.
	await world.tell("schedule");
	expect(passes(world)).toBe(false);
});

it("holds the pull request back while merges are paused", async () => {
	const world = await proposed();
	await world.label("owner");
	expect(passes(world)).toBe(true);
	const at = new Date().toISOString();
	const problem = {
		breaker: "failedVerifications",
		at,
		ticket: 7,
		detail: "ci",
	};
	world.github.record("operations.json", {
		version: 1,
		problems: [],
		pauses: [
			{
				id: "p1",
				breaker: "failedVerifications",
				operations: ["merge"],
				at,
				problems: [problem],
			},
		],
	});
	await world.tell("schedule");
	expect(world.gate()).toMatchObject({
		conclusion: "action_required",
		output: { title: "Merges are paused" },
	});
	await world.pushed();
	await world.label("owner");
	expect(passes(world)).toBe(false);
	const notice = [...world.github.issues.values()].find(({ title }) =>
		title.startsWith("The factory paused merges"),
	);
	if (!notice) throw Error("Nobody was told");
	world.github.close(notice.number, "owner");
	await world.tell("issues", { action: "closed", issue: notice });
	expect(passes(world)).toBe(true);
});

it("does nothing twice", async () => {
	const world = await proposed();
	const event = world.labeling("owner");
	await world.run(event);
	await world.run(event.again());
	for (const name of ["schedule", "workflow_dispatch"]) await world.tell(name);
	expect(world.github.checkRuns).toHaveLength(1);
	expect(world.comments()).toEqual([]);
});

it("clears two pull requests with the same commit on their own", async () => {
	const world = await proposed();
	world.github.refs.set("refs/heads/other", world.head());
	const other = world.open(51, "other");
	await world.label("owner");
	await world.label("owner", { about: other });
	await world.label("owner", { about: other, action: "unlabeled" });
	await world.tell("schedule");
	expect(passes(world)).toBe(true);
	await world.label("owner", { action: "unlabeled" });
	await world.tell("schedule");
	expect(passes(world)).toBe(false);
});

it("leaves other labels alone", async () => {
	const world = await proposed();
	world.github.label(world.pull.number, "bug", "owner");
	await world.tell("pull_request_target", {
		action: "labeled",
		label: { name: "bug" },
		pull_request: { number: 50, head: { ref: "feature" } },
	});
	expect(world.github.writes).toEqual([]);
});

it("looks again when somebody comments on the pull request", async () => {
	const world = await proposed();
	world.github.checksOf = () => [{ name: "ci", status: "queued" }];
	await world.label("owner");
	world.github.checksOf = () => [{ name: "ci" }];
	await world.tell("issue_comment", {
		action: "created",
		issue: { number: 50, title: "x", body: "x", pull_request: {} },
	});
	expect(passes(world)).toBe(true);
});
