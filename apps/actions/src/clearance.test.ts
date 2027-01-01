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
		expect.stringContaining("this is the factory's work"),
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
	// Another pull request could start from the old one.
	expect(passes(world, first)).toBe(false);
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
	world.withoutLog();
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
	world.withoutLog();
	world.github.permissions.set("triager", "triage");
	const old = world.labeling("triager");
	// In the same second, as far as GitHub says.
	world.github.now = new Date(world.github.now.getTime() - 60_000);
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

it("says so when nothing shows which commit got the label", async () => {
	const world = await proposed();
	world.withoutLog();
	world.labeling("owner");
	await world.tell("schedule");
	// The run for the label may still be on its way.
	expect(world.labels()).toEqual(["skip-factory-review"]);
	expect(world.gate()).toBeUndefined();
	await afterHours(world, 2);
	expect(world.gate()).toBeUndefined();
	expectRefusal(world, "GitHub did not tell the factory");
});

it("needs no event where GitHub's log of the branch can be read", async () => {
	// In public repositories, GitHub blocks the events of pull requests.
	const world = await proposed();
	world.labeling("owner");
	await world.tell("schedule");
	expect(passes(world)).toBe(true);

	const late = await proposed();
	late.labeling("owner");
	await afterHours(late, 48);
	expect(passes(late)).toBe(true);

	const comment = await proposed();
	comment.labeling("owner");
	await comment.tell("issue_comment", {
		action: "created",
		issue: { number: 50, title: "x", body: "x", pull_request: {} },
	});
	expect(passes(comment)).toBe(true);
});

it("takes a clearance back from a commit whose replacement nobody reported", async () => {
	const world = await proposed();
	const first = world.head();
	world.labeling("owner");
	await world.tell("schedule");
	expect(passes(world, first)).toBe(true);
	world.push();
	await world.tell("schedule");
	expectRefusal(world, "add the label again");
	expect(passes(world, first)).toBe(false);
});

it("goes by when the branch got its commit, not by when the commit was pushed", async () => {
	const world = await proposed();
	const hidden = world.push("elsewhere", world.head());
	world.labeling("owner");
	world.github.refs.set("refs/heads/feature", hidden);
	await world.tell("schedule");
	expect(world.gate(hidden)).toBeUndefined();
	expectRefusal(world, "add the label again");

	// Within the same second, nobody knows which was first.
	const close = await proposed();
	const earlier = close.push("elsewhere", close.head());
	close.github.refs.set("refs/heads/feature", earlier);
	close.labeling("owner");
	await close.tell("schedule");
	expect(close.gate(earlier)).toBeUndefined();
});

it("waits when GitHub's log does not know the latest commit yet", async () => {
	const world = await proposed();
	const log = world.github.moves.splice(0);
	world.labeling("owner");
	await world.tell("schedule");
	expect(world.gate()).toBeUndefined();
	expect(world.labels()).toEqual(["skip-factory-review"]);
	world.github.moves.push(...log);
	await world.tell("schedule");
	expect(passes(world)).toBe(true);

	// It still shows the one from before, which is older than the label.
	const behind = await proposed();
	const late = behind.github.moves.slice();
	behind.labeling("owner");
	const pushed = behind.push();
	behind.github.moves.splice(0, Number.POSITIVE_INFINITY, ...late);
	behind.github.pushedAt.delete(pushed);
	await behind.tell("schedule");
	expect(behind.gate(pushed)?.conclusion).not.toBe("success");
});

it("does not go by the log for a fork, whose owner can give its name away", async () => {
	const world = await proposed();
	for (const repo of [{ full_name: "stranger/shop" }, null]) {
		Object.assign(world.pull.head, { repo });
		world.labeling("owner");
		await world.tell("schedule");
		expect(world.gate()).toBeUndefined();
	}
});

it("does not cover what was pushed while the pull request was closed", async () => {
	const world = await proposed();
	world.pull.state = "closed";
	// The page of a closed pull request goes on showing its last commit.
	const hidden = world.push();
	world.labeling("owner");
	world.reopen();
	await world.tell("schedule");
	expect(world.gate(hidden)).toBeUndefined();
	expectRefusal(world, "add the label again");
	world.later();
	await world.label("owner");
	expect(passes(world, hidden)).toBe(true);
});

/** Somebody let a commit through, and GitHub reports nothing that follows. */
async function unreported() {
	const world = await proposed();
	world.labeling("owner");
	await world.tell("schedule");
	expect(passes(world)).toBe(true);
	return { ...world, first: world.head() };
}
it("takes it back from a replaced commit, whatever became of the label", async () => {
	const off = await unreported();
	off.push();
	off.labeling("owner", { action: "unlabeled" });
	await off.tell("schedule");
	expect(passes(off, off.first)).toBe(false);

	const moved = await unreported();
	moved.push();
	moved.labeling("owner", { action: "unlabeled" });
	moved.labeling("owner");
	await moved.tell("schedule");
	expect(passes(moved, moved.first)).toBe(false);
	expect(passes(moved)).toBe(true);

	const many = await unreported();
	for (let count = 0; count < 120; count++) many.push();
	await many.tell("schedule");
	expect(passes(many, many.first)).toBe(false);
});

it("takes it back from a closed pull request that nobody reported", async () => {
	for (const isLabelOff of [false, true]) {
		const world = await unreported();
		if (isLabelOff) world.labeling("owner", { action: "unlabeled" });
		world.close();
		await world.tell("schedule");
		expect(passes(world)).toBe(false);
	}
});

it("still takes it back when the hourly look was missing for hours", async () => {
	const world = await unreported();
	world.push();
	await afterHours(world, 20);
	expect(passes(world, world.first)).toBe(false);
});

it("sees a closed pull request or a lost label at once when somebody comments", async () => {
	const comment = {
		action: "created",
		issue: { number: 50, title: "x", body: "x", pull_request: {} },
	};
	const off = await unreported();
	off.labeling("owner", { action: "unlabeled" });
	await off.tell("issue_comment", comment);
	expect(passes(off)).toBe(false);

	const closed = await unreported();
	closed.close();
	await closed.tell("issue_comment", comment);
	expect(passes(closed)).toBe(false);
});

it("asks only about commits of people that lost their place in the last day", async () => {
	const world = await proposed();
	const old = world.head();
	world.push();
	const agents = world.push("factory/ticket-9", world.base);
	world.push("factory/ticket-9");
	const asked = () =>
		world.github.requests
			.filter(({ path }) => path.includes("filter=all"))
			.map(({ path }) => path.split("/")[5]);
	await world.tell("schedule");
	expect(asked()).toContain(old);
	expect(asked()).not.toContain(agents);
	// A new branch had no commit before.
	expect(asked()).not.toContain("0".repeat(40));
	world.github.requests.length = 0;
	await afterHours(world, 30);
	expect(asked()).not.toContain(old);

	const closed = await proposed();
	closed.close();
	await afterHours(closed, 30);
	expect(closed.github.checkRuns).toEqual([]);
	expect(
		closed.github.requests.some(({ path }) => path.includes("filter=all")),
	).toBe(false);
});

it("does not say that a commit is newer when it does not know", async () => {
	const world = await proposed();
	world.withoutLog();
	world.github.pushedAt.delete(world.head());
	world.labeling("owner");
	await world.tell("schedule");
	expectRefusal(world, "GitHub did not tell the factory");
});

it("reads the log of exactly this branch", async () => {
	const world = await proposed();
	const name = "fix/a&ref=refs/heads/main#1+2";
	world.push(name, world.base);
	const other = world.open(51, name);
	world.labeling("owner", { about: other });
	await world.tell("schedule");
	expect(passes(world, world.github.branch(name))).toBe(true);

	// A log that leaves the question for a branch aside tells nothing about it.
	const mixed = await proposed();
	const hidden = mixed.push("elsewhere", mixed.head());
	mixed.labeling("owner");
	mixed.github.refs.set("refs/heads/feature", hidden);
	const elsewhere = mixed.github.moves.filter(({ ref }) =>
		ref.endsWith("elsewhere"),
	);
	mixed.github.refuse("GET", "/activity", () => ({
		status: 200,
		headers: {},
		body: elsewhere,
	}));
	await mixed.tell("schedule");
	expect(mixed.gate(hidden)).toBeUndefined();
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

/** The merge of a ticket turned out to be broken. */
function pause(world: World) {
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
}
it("holds the pull request back while merges are paused", async () => {
	const world = await proposed();
	await world.label("owner");
	expect(passes(world)).toBe(true);
	pause(world);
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

it("does not cover an older commit that came before the run for the label", async () => {
	const world = await proposed();
	const hidden = world.push("elsewhere", world.head());
	const event = world.labeling("owner");
	world.github.refs.set("refs/heads/feature", hidden);
	await world.run(event);
	expect(world.gate(hidden)).toBeUndefined();
});

it("takes nothing from an earlier label when the old commit comes back", async () => {
	const world = await proposed();
	const first = world.head();
	await world.label("owner");
	// Nobody reported the push, or that somebody took the label off.
	const second = world.push();
	world.labeling("owner", { action: "unlabeled" });
	await world.label("owner");
	expect(passes(world, second)).toBe(true);
	world.github.refs.set("refs/heads/feature", first);
	await world.tell("schedule");
	expect(passes(world, first)).toBe(false);
});

it("takes it back when somebody pushes while the factory clears the commit", async () => {
	const world = await proposed();
	const first = world.head();
	world.github.beforeNext("POST", "/check-runs", async () => {
		await world.pushed();
	});
	await world.label("owner");
	expect(passes(world, first)).toBe(false);
	expect(passes(world)).toBe(false);
});

it("keeps what a merged commit shows", async () => {
	const world = await proposed();
	await world.label("owner");
	const head = world.head();
	world.merge(world.pull);
	await world.report("closed");
	await world.tell("schedule");
	expect(passes(world, head)).toBe(true);
});

it.each([
	["reviewed", "ready-to-merge"],
	["only opened", "in-review"],
])("does not clear what the factory %s, after its pull request was closed", async (_what, state) => {
	const factory = await published([reviewed(finding), reviewed()]);
	if (state !== "in-review") await factory.settle("needs-rework");
	factory.pull.state = "closed";
	const world = await proposed(reviewing, factory);
	world.github.refs.set("refs/heads/feature", factory.head());
	await world.label("owner");
	expectRefusal(world, "this is the factory's work");
});

it("knows the factory's pull requests by their author and by their branch", async () => {
	const world = await proposed();
	world.pull.user = { login: "factory-review[bot]", type: "Bot" };
	await world.label("owner");
	expectRefusal(world, "this is the factory's work");

	const branch = await proposed();
	const named = branch.open(51, "factory/ticket-9");
	branch.push("factory/ticket-9", branch.base);
	await branch.label("owner", { about: named });
	expect(passes(branch, branch.github.branch("factory/ticket-9"))).toBe(false);
	expect(branch.comments(51)).toEqual([
		expect.stringContaining("this is the factory's work"),
	]);
});

it("is not impressed by the name of a branch in a fork", async () => {
	const world = await proposed();
	await world.label("owner");
	// A stranger opens one with the same commit.
	world.github.refs.set("refs/heads/factory/ticket-99", world.head());
	const fork = world.open(51, "factory/ticket-99");
	Object.assign(fork.head, { repo: { full_name: "stranger/shop" } });
	await world.tell("schedule");
	expect(passes(world)).toBe(true);
	expect(world.labels()).toEqual(["skip-factory-review"]);
	// It can be cleared like any other.
	await world.label("owner", { action: "unlabeled" });
	await world.label("owner", { about: fork });
	expect(passes(world)).toBe(true);
});

it("leaves the clearance of one alone when another label does not count", async () => {
	const world = await proposed();
	world.github.permissions.set("writer", "write");
	await world.label("owner");
	world.github.refs.set("refs/heads/other", world.head());
	const other = world.open(51, "other");
	await world.label("writer", { about: other });
	expect(world.labels(other)).toEqual([]);
	expect(passes(world)).toBe(true);
});

it("clears a commit that another pull request had before", async () => {
	const world = await proposed();
	await world.label("owner");
	world.pull.state = "closed";
	world.github.refs.set("refs/heads/other", world.head());
	const other = world.open(51, "other");
	world.later();
	// The run takes time before it takes the old one back.
	world.github.beforeNext(
		"GET",
		"/issues/51/timeline?per_page=100",
		() => new Promise((resolve) => setTimeout(resolve, 20)),
	);
	await world.label("owner", { about: other });
	expect(passes(world)).toBe(true);
});

it("fails loudly when it cannot take a clearance back, and still does the rest", async () => {
	const world = await proposed();
	await world.label("owner");
	world.push("other", world.base);
	const other = world.open(51, "other");
	await world.label("owner", { about: other });
	world.labeling("owner", { action: "unlabeled" });
	world.labeling("owner", { about: other, action: "unlabeled" });
	let isRefused = false;
	const refuseOnce: (typeof world.github.failures)[number] = (request) => {
		if (isRefused || !request.path.endsWith("/check-runs")) return undefined;
		isRefused = true;
		return { status: 403, headers: {}, body: { message: "No" } };
	};
	world.github.failures.push(...Array(100).fill(refuseOnce));
	await expect(world.tell("schedule")).rejects.toThrow("Not every clearance");
	const left = [world.head(), world.github.branch("other")].filter((sha) =>
		passes(world, sha),
	);
	expect(left).toHaveLength(1);
	await world.tell("schedule");
	expect(passes(world)).toBe(false);
	expect(passes(world, world.github.branch("other"))).toBe(false);
});

it("does not wait for its own checks", async () => {
	const world = await proposed();
	// The review App said "action required" on this commit.
	world.github.suites.push({ conclusion: "action_required", app: { id: 22 } });
	await world.label("owner");
	expect(passes(world)).toBe(true);
});

it("gives the checks of a new commit time to appear", async () => {
	const world = await proposed();
	let times = 0;
	world.github.checksOf = () =>
		times++ ? [{ name: "ci", status: "in_progress" }] : [];
	await world.label("owner");
	expect(world.github.checkRuns).toMatchObject([
		{ conclusion: "action_required" },
	]);
});

it("does not clear a commit that the factory decided on, whoever made it", async () => {
	const world = await proposed();
	world.github.checkRuns.push({
		id: 1,
		name: "Factory / merge-eligibility",
		head_sha: world.head(),
		external_id: "gate-review-1",
		status: "completed",
		conclusion: "failure",
		completed_at: world.github.now.toISOString(),
		output: {},
		app: { id: 22 },
	});
	await world.label("owner");
	expectRefusal(world, "this is the factory's work");
});

it("notices a pause that starts while it clears a commit", async () => {
	const world = await proposed();
	world.github.beforeNext("POST", "/check-runs", async () => pause(world));
	await world.label("owner");
	expect(world.gate()?.output).toMatchObject({ title: "Merges are paused" });
});

it("takes it back from a commit that was replaced before the run began", async () => {
	const world = await proposed();
	const first = world.head();
	await world.label("owner");
	const event = world.labeling("owner", { action: "unlabeled" });
	world.push();
	await world.run(event);
	expect(passes(world, first)).toBe(false);
});

it("keeps a label that counts when another clearance of the commit ends meanwhile", async () => {
	const world = await proposed();
	await world.label("owner");
	world.github.refs.set("refs/heads/other", world.head());
	const other = world.open(51, "other");
	world.later();
	const event = world.labeling("owner", { about: other });
	// The first one is closed after this run has looked at it.
	const head = world.head();
	world.github.beforeNext(
		"GET",
		`/commits/${head}/check-runs?filter=latest&per_page=100`,
		async () => {
			world.pull.state = "closed";
			await new Promise((resolve) => setTimeout(resolve, 20));
			await world.report("closed");
		},
	);
	await world.run(event);
	expect(world.gate()).toMatchObject({
		conclusion: "success",
		external_id: expect.stringContaining("clearance-51-"),
	});
	expect(world.labels(other)).toEqual(["skip-factory-review"]);
});

it("does not take back a clearance that is newer than its own list", async () => {
	const world = await proposed();
	const head = world.head();
	// The hourly run has listed the pull request without the label.
	const evidence = `/commits/${head}/check-runs?check_name=Factory%20%2F%20merge-eligibility&filter=all&per_page=100`;
	world.github.beforeNext("GET", evidence, () => world.label("owner"));
	await world.tell("schedule");
	expect(passes(world)).toBe(true);
	await world.tell("schedule");
	expect(passes(world)).toBe(true);
	expect(world.labels()).toEqual(["skip-factory-review"]);
});

it("follows a fork whose branch is named like one of the factory", async () => {
	const world = await proposed();
	const branch = "factory/ticket-99";
	world.push(branch, world.base);
	const fork = world.open(51, branch);
	Object.assign(fork.head, { repo: { full_name: "stranger/shop" } });
	await world.label("owner", { about: fork });
	const head = world.github.branch(branch);
	expect(passes(world, head)).toBe(true);
	fork.state = "closed";
	await world.report("closed", fork);
	expect(passes(world, head)).toBe(false);
});

it("takes clearances back even when its records cannot be read", async () => {
	const world = await proposed();
	await world.label("owner");
	world.labeling("owner", { action: "unlabeled" });
	world.github.record("operations.json", { version: 1, pauses: "?" });
	await expect(world.tell("schedule")).rejects.toThrow();
	expect(passes(world)).toBe(false);
});

it("counts the second label where GitHub does not know when a commit came", async () => {
	const world = await proposed();
	// A fork, in a project whose workflows never run for it.
	world.withoutLog();
	world.github.pushedAt.delete(world.head());
	await world.label("owner");
	expectRefusal(world, "An admin can add it once more");
	world.later();
	await world.label("owner");
	expect(passes(world)).toBe(true);
});
