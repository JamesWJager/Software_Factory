import { expect, it, vi } from "vitest";
import {
	finding,
	published,
	reviewed,
	reviewing,
	usage,
	works,
} from "../../../tests/support/factory-world.js";

// Each test starts many Git processes, which take longer on a busy machine.
vi.setConfig({ testTimeout: 30_000 });

type World = Awaited<ReturnType<typeof published>>;
const upToDate = {
	...reviewing,
	pullRequests: { requireUpToDate: true, maxUpdates: 2 },
};
const migration = {
	...works,
	edit: { ...works.edit, "db/migrations/1.sql": "drop table a;\n" },
};

/** Somebody else's change is merged into the default branch. */
function moveOn({ github }: World, files: Record<string, string>) {
	const main = github.branch("main") ?? "";
	const entries = new Map(
		github.trees.get(github.commits.get(main)?.tree ?? ""),
	);
	for (const [path, content] of Object.entries(files))
		entries.set(path, { mode: "100644", sha: github.addBlob(content) });
	const { sha } = github.addCommit(github.addTree(entries), [main], "Other");
	github.refs.set("refs/heads/main", sha);
	return sha;
}
/** The checks on the default branch end, which is when others can go on. */
const developed = ({ tell }: World) =>
	tell("workflow_run", {
		workflow_run: { head_branch: "main" },
		repository: { default_branch: "main" },
	});
const gate = (world: World) => world.checks("merge-eligibility").at(-1);
const comments = ({ github, pull }: World) =>
	(github.comments.get(pull.number) ?? []).map(({ body }) => body);
const merges = ({ github }: World) =>
	github.writes.filter(({ path }) => path.endsWith("/merges"));
const approve = ({ github, pull, head }: World) =>
	github.review(pull.number, "APPROVED", head());

it.each([
	reviewing,
	{ ...reviewing, pullRequests: {} },
])("leaves a pull request behind unless the project asks for more: %j", async (settings) => {
	const world = await published(Array(2).fill(reviewed()), settings);
	await world.settle();
	const head = world.head();
	moveOn(world, { "x.md": "x" });
	await developed(world);
	await world.tell("schedule");
	expect(world.head()).toBe(head);
	expect(world.labels()).toEqual(["ready-to-merge"]);
	expect(merges(world)).toEqual([]);
});

it("updates a finished pull request and goes through everything again", async () => {
	const world = await published(Array(5).fill(reviewed()), upToDate);
	const { github } = world;
	await world.settle();
	const old = world.head();
	const runs = world.given.length;
	const main = moveOn(world, { "x.md": "x" });
	await developed(world);
	const head = world.head();
	expect(github.commits.get(head)?.parents).toEqual([old, main]);
	expect(world.labels()).toEqual(["in-review"]);
	expect(gate(world)).toMatchObject({ conclusion: "success", head_sha: old });
	expect(comments(world).filter((body) => body.includes(main))).toHaveLength(1);

	await world.settle();
	expect(world.given.length).toBe(runs * 2 - 1);
	expect(world.labels()).toEqual(["ready-to-merge"]);
	expect(gate(world)).toMatchObject({ conclusion: "success", head_sha: head });
	// It is up to date now, so nothing is left to do.
	await world.tell("schedule");
	expect(world.head()).toBe(head);
	expect(merges(world)).toHaveLength(1);
});

it("asks for a new approval of a protected change after an update", async () => {
	const world = await published(Array(6).fill(reviewed()), upToDate, migration);
	approve(world);
	await world.settle();
	expect(world.labels()).toEqual(["ready-to-merge"]);
	moveOn(world, { "x.md": "x" });
	await developed(world);
	await world.settle();
	expect(world.labels()).toEqual(["needs-approval"]);
	expect(gate(world)?.conclusion).toBe("action_required");
	// GitHub shows the earlier approval at the new commit.
	expect(
		world.github.reviews
			.get(world.pull.number)
			?.filter(({ state }) => state === "APPROVED"),
	).toMatchObject([{ commit_id: world.head() }]);
	await world.tell("schedule");
	expect(world.labels()).toEqual(["needs-approval"]);
	approve(world);
	await world.tell("schedule");
	expect(world.labels()).toEqual(["ready-to-merge"]);
	expect(gate(world)?.conclusion).toBe("success");
});

it("updates a change before a person has to approve it", async () => {
	const world = await published(Array(6).fill(reviewed()), upToDate, migration);
	moveOn(world, { "x.md": "x" });
	await world.settle();
	expect(merges(world)).toHaveLength(1);
	expect(world.labels()).toEqual(["needs-approval"]);
	expect(gate(world)?.head_sha).toBe(world.head());
});

const resolved = (content: string) => ({
	edit: { "src/a.ts": content },
	output: {
		status: "completed",
		title: "Keep both values of a",
		description: "The default branch wanted 9, and the ticket 2.",
		disputes: [],
	},
	usage,
});
const theirs = { "src/a.ts": "export const a = 9;\n", "x.md": "x" };

it("gives a conflict to the author, and reviews what it makes of it", async () => {
	const world = await published(
		[
			...Array(2).fill(reviewed()),
			resolved("export const a = 11;\n"),
			...Array(2).fill(reviewed()),
		],
		upToDate,
	);
	const { github } = world;
	await world.settle();
	const old = world.head();
	const main = moveOn(world, theirs);
	await developed(world);
	expect(world.head()).toBe(old);
	expect(world.labels()).toEqual(["needs-rework"]);
	expect(gate(world)?.conclusion).toBe("failure");
	expect(comments(world).join("\n")).toContain("changed the same lines");

	const work = world.nextWork();
	await work.decide();
	const [run] = work.request().runs;
	expect(run.request).toMatchObject({ base: old, merge: main });
	expect(run.request.prompt).toContain(`Its commit ${main} is merged`);
	expect(run.request.prompt).not.toContain("No findings are recorded");
	await work.agent();
	await work.publish();
	const commit = github.commits.get(world.head());
	expect(commit?.parents).toEqual([old, main]);
	expect([...(github.trees.get(commit?.tree ?? "") ?? [])]).toEqual(
		expect.arrayContaining([
			["x.md", expect.anything()],
			[
				"src/a.ts",
				{ mode: "100644", sha: github.addBlob("export const a = 11;\n") },
			],
		]),
	);
	await world.settle();
	expect(world.labels()).toEqual(["ready-to-merge"]);
	expect(gate(world)).toMatchObject({
		conclusion: "success",
		head_sha: world.head(),
	});
	expect(world.given).toHaveLength(6);
});

it("counts a conflict that stays unresolved as an attempt, up to the limit", async () => {
	const world = await published(
		[
			...Array(2).fill(reviewed()),
			...Array(2).fill({
				...resolved(""),
				edit: { "notes.md": "I could not decide." },
			}),
		],
		{ ...upToDate, budgets: { maxAttempts: 2 } },
	);
	await world.settle();
	const head = world.head();
	moveOn(world, theirs);
	await developed(world);
	await world.settle();
	expect(world.labels()).toEqual(["ready-for-human"]);
	expect(world.head()).toBe(head);
	expect(
		world.github.comments
			.get(7)
			?.map(({ body }) => body)
			.join("\n"),
	).toContain("It left a conflict in src/a.ts");
});

it("does not accept a dispute for an answer to a conflict", async () => {
	const minor = { ...finding, severity: "minor" };
	const dispute = {
		output: {
			status: "disputed",
			disputes: [{ finding: 1, reason: "It is fine." }],
		},
		usage,
	};
	const world = await published(
		[reviewed(minor), reviewed(), ...Array(4).fill(dispute)],
		{ ...upToDate, budgets: { maxAttempts: 2 } },
	);
	await world.settle();
	expect(world.labels()).toEqual(["ready-to-merge"]);
	moveOn(world, theirs);
	await developed(world);
	await world.settle();
	expect(world.labels()).toEqual(["ready-for-human"]);
	expect(world.given.filter((run) => run.includes("rework"))).toHaveLength(2);
});

it("gives a conflict beside a workflow file to a person at once", async () => {
	const world = await published(Array(6).fill(reviewed()), upToDate);
	const { github } = world;
	const { tree = "" } = github.commits.get(world.head()) ?? {};
	const files = new Map(github.trees.get(tree));
	files.set(".github/workflows/x.yml", {
		mode: "100644",
		sha: github.addBlob("on: push"),
	});
	const { sha } = github.addCommit(
		github.addTree(files),
		[world.head()],
		"By hand",
	);
	github.refs.set("refs/heads/factory/ticket-7", sha);
	await world.tell("pull_request_target", {
		pull_request: { head: { ref: "factory/ticket-7" } },
	});
	await world.settle();
	expect(world.labels()).toEqual(["needs-approval"]);
	moveOn(world, theirs);
	await developed(world);
	expect(world.labels()).toEqual(["ready-for-human"]);
	expect(world.given.filter((run) => run.includes("rework"))).toEqual([]);
	expect(
		github.comments
			.get(7)
			?.map(({ body }) => body)
			.join("\n"),
	).toContain("changes a workflow file");
});

it("goes on after a person resolved a conflict and handed the ticket back", async () => {
	const world = await published(
		[
			...Array(2).fill(reviewed()),
			...Array(2).fill({ ...resolved(""), edit: { "notes.md": "x" } }),
			...Array(2).fill(reviewed()),
		],
		{ ...upToDate, budgets: { maxAttempts: 2 } },
	);
	const { github } = world;
	await world.settle();
	const old = world.head();
	const main = moveOn(world, theirs);
	await developed(world);
	await world.settle();
	expect(world.labels()).toEqual(["ready-for-human"]);
	const { tree = "" } = github.commits.get(main) ?? {};
	const { sha } = github.addCommit(tree, [old, main], "By hand");
	const files = new Map(github.trees.get(tree));
	files.set("src/a.ts", {
		mode: "100644",
		sha: github.addBlob("export const a = 3;\n"),
	});
	const fixed = github.addCommit(github.addTree(files), [sha], "By hand");
	github.refs.set("refs/heads/factory/ticket-7", fixed.sha);
	await world.tell("pull_request_target", {
		pull_request: { head: { ref: "factory/ticket-7" } },
	});
	await world.run(world.authorize());
	await world.settle();
	expect(world.labels()).toEqual(["ready-to-merge"]);
	expect(gate(world)).toMatchObject({
		conclusion: "success",
		head_sha: fixed.sha,
	});
});

it("tells the reviewers which files were in conflict", async () => {
	const world = await published(
		[
			...Array(2).fill(reviewed()),
			resolved("export const a = 11;\n"),
			...Array(2).fill(reviewed()),
		],
		upToDate,
	);
	await world.settle();
	moveOn(world, theirs);
	await developed(world);
	await world.run(world.nextWork());
	const review = world.nextWork();
	await review.decide();
	expect(review.request().runs[0].request.prompt).toContain(
		"had both changed `src/a.ts`",
	);
	expect(comments(world).join("\n")).toContain("had both changed `src/a.ts`");
});

it("asks a person when GitHub does not take what an agent resolved", async () => {
	const world = await published(
		[...Array(2).fill(reviewed()), resolved("export const a = 11;\n")],
		upToDate,
	);
	await world.settle();
	moveOn(world, theirs);
	await developed(world);
	world.github.refuse("POST", "/git/blobs", () => ({
		status: 403,
		headers: {},
		body: { message: "Resource not accessible by integration" },
	}));
	await world.settle();
	expect(world.labels()).toEqual(["ready-for-human"]);
	expect(
		world.github.comments
			.get(7)
			?.map(({ body }) => body)
			.join("\n"),
	).toContain("then add `ready-for-agent` yourself");
});

it("asks a person when GitHub does not let the factory update it", async () => {
	const world = await published(Array(4).fill(reviewed()), upToDate);
	await world.settle();
	world.github.refuse("POST", "/merges", () => ({
		status: 403,
		headers: {},
		body: { message: "Resource not accessible by integration" },
	}));
	moveOn(world, { ".github/workflows/ci.yml": "name: CI" });
	await developed(world);
	await world.tell("schedule");
	expect(world.labels()).toEqual(["ready-to-merge"]);
	expect(
		comments(world).filter((body) => body.includes("Update branch")),
	).toHaveLength(1);
	expect(world.records(7)).toMatchObject({ updates: [{ refused: true }] });
});

it("stops updating a pull request that nobody merges", async () => {
	const world = await published(Array(8).fill(reviewed()), upToDate);
	await world.settle();
	for (const name of ["1.md", "2.md", "3.md"]) {
		moveOn(world, { [name]: "x" });
		await developed(world);
		await world.settle();
	}
	await world.tell("schedule");
	expect(merges(world)).toHaveLength(2);
	expect(world.labels()).toEqual(["ready-to-merge"]);
	expect(
		comments(world).filter((body) => body.includes("2 times")),
	).toHaveLength(1);
});

it("finishes an update whose answer never arrived", async () => {
	const world = await published(Array(5).fill(reviewed()), upToDate);
	await world.settle();
	moveOn(world, { "x.md": "x" });
	world.github.loseAnswerTo("POST", "/merges");
	await developed(world);
	await world.tell("schedule");
	await world.settle();
	expect(merges(world)).toHaveLength(1);
	expect(world.labels()).toEqual(["ready-to-merge"]);
	expect(world.records(7)).toMatchObject({ updates: [{}] });
	expect(gate(world)?.head_sha).toBe(world.head());
});

it("tries an update again that never reached GitHub, without counting it twice", async () => {
	const world = await published(Array(5).fill(reviewed()), upToDate);
	await world.settle();
	moveOn(world, { "x.md": "x" });
	world.github.breakNext("POST", "/merges");
	await developed(world);
	expect(world.labels()).toEqual(["ready-to-merge"]);
	const main = moveOn(world, { "y.md": "y" });
	await world.tell("schedule");
	expect(world.github.commits.get(world.head())?.parents[1]).toBe(main);
	expect((world.records(7) as { updates: object[] }).updates).toHaveLength(1);
});

it("does not update anything while merges are paused", async () => {
	const world = await published(Array(4).fill(reviewed()), upToDate);
	await world.settle();
	const at = new Date().toISOString();
	world.github.record("operations.json", {
		version: 1,
		problems: [],
		pauses: [
			{
				id: "p1",
				breaker: "failedVerifications",
				operations: ["merge"],
				at,
				problems: [
					{
						breaker: "failedVerifications",
						at,
						ticket: 7,
						detail: "ci failed",
					},
				],
			},
		],
	});
	moveOn(world, { "x.md": "x" });
	await developed(world);
	await world.tell("schedule");
	expect(merges(world)).toEqual([]);
});

it("begins only one update when two jobs want one", async () => {
	const world = await published(Array(4).fill(reviewed()), upToDate);
	await world.settle();
	const { github, labels } = world;
	const document = structuredClone(world.records(7)) as {
		record: { ticket: number; head: string; pullRequest: number };
		updates?: object[];
	};
	moveOn(world, { "x.md": "x" });
	// Another job got there first, and its ticket goes through its reviews.
	github.addIssue(8, {
		title: "Other",
		body: "x",
		labels: [{ name: "in-review" }],
	});
	github.record("tickets/8.json", {
		...document,
		record: { ...document.record, ticket: 8, state: "in-review" },
		updates: [
			{
				at: new Date().toISOString(),
				head: "a".repeat(40),
				onto: "b".repeat(40),
			},
		],
	});
	await developed(world);
	expect(merges(world)).toEqual([]);
	expect(labels()).toEqual(["ready-to-merge"]);
});

it("asks a person at once when a conflict leaves nothing to do", async () => {
	const world = await published(
		[...Array(2).fill(reviewed()), resolved("export const a = 9;\n")],
		upToDate,
	);
	await world.settle();
	// Only this file was changed, and the default branch wins.
	moveOn(world, theirs);
	await developed(world);
	await world.settle();
	expect(world.labels()).toEqual(["ready-for-human"]);
	expect(world.given.filter((run) => run.includes("rework"))).toHaveLength(1);
});

/** Another ticket whose issue is gone, so nothing about it can go on. */
function lost(world: World, state: string, ticket: number) {
	const found = world.records(7) as {
		record: { ticket: number; head: string };
	};
	world.github.record(`tickets/${ticket}.json`, {
		...found,
		record: {
			...found.record,
			ticket,
			state,
			head: "a".repeat(40),
			...(state === "verifying" && { mergeCommit: "c".repeat(40) }),
		},
		updates: [
			{
				at: new Date().toISOString(),
				head: "9".repeat(40),
				onto: "b".repeat(40),
			},
		],
	});
}
it.each([
	"in-review",
	"needs-rework",
	"in-progress",
	"verifying",
	"ready-to-merge",
])("does not wait for a ticket in %s whose issue is gone", async (state) => {
	const world = await published(Array(4).fill(reviewed()), upToDate);
	await world.settle();
	lost(world, state, 3);
	moveOn(world, { "x.md": "x" });
	await world.tell("issue_comment", {
		action: "created",
		issue: {
			number: world.pull.number,
			pull_request: {},
			title: "x",
			body: "",
		},
	});
	expect(merges(world)).toHaveLength(1);
});

it("lets others go on when an update fails for hours, whatever moves on", async () => {
	const world = await published(Array(5).fill(reviewed()), upToDate);
	const { github } = world;
	await world.settle();
	const found = world.records(7) as { record: { head: string } };
	const old = found.record.head;
	const hours = (count: number) =>
		new Date(Date.now() - count * 3_600_000).toISOString();
	moveOn(world, { "x.md": "x" });
	github.breakNext("POST", "/merges");
	await developed(world);
	const begun = () =>
		(world.records(7) as { updates: { at: string; onto: string }[] }).updates;
	const [first] = begun();
	const main = moveOn(world, { "y.md": "y" });
	github.breakNext("POST", "/merges");
	await developed(world);
	expect(begun()).toEqual([{ at: first?.at, head: old, onto: main }]);
	// Now it is old enough that the others no longer wait for it.
	github.record("tickets/7.json", {
		...(world.records(7) as object),
		version: 1,
		updates: [{ ...first, at: hours(4), onto: main }],
	});
	await developed(world);
	expect(merges(world).length).toBeGreaterThan(0);
	expect(world.labels()).toEqual(["in-review"]);
});
