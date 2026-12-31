import { expect, it, vi } from "vitest";
import { published, reviewed } from "../../../tests/support/factory-world.js";

// Each test starts many Git processes, which take longer on a busy machine.
vi.setConfig({ testTimeout: 30_000 });

type World = Awaited<ReturnType<typeof published>>;
const passed = [{ name: "ci" }];
const failed = [
	{
		name: "ci",
		conclusion: "failure",
		output: { title: "a is 2", summary: "See #7, @owner" },
	},
];
const closed = { pull_request: { head: { ref: "factory/ticket-7" } } };
/** Checks ended on the development branch. */
const developed = ({ tell }: World) =>
	tell("workflow_run", {
		workflow_run: { head_branch: "main" },
		repository: { default_branch: "main" },
	});
/** A reviewed change that a person merged. */
async function merged(checks: object[], more?: Record<string, string>) {
	const world = await published([reviewed(), reviewed()]);
	await world.settle();
	const mergeCommit = world.merge(more);
	const { github } = world;
	github.checksOf = (sha) => (sha === mergeCommit ? checks : passed) as [];
	await world.tell("pull_request_target", closed);
	await world.settle();
	return { ...world, mergeCommit };
}
const issue = ({ github }: World, number = 7) => github.issues.get(number);
const comments = ({ github }: World, number = 7) =>
	(github.comments.get(number) ?? []).map(({ body }) => body);
/** Tickets that the factory opened itself. */
const correctives = ({ github }: World) =>
	[...github.issues.values()].filter(({ body }) =>
		body?.startsWith("<!-- factory:corrective "),
	);

/** Somebody adds a commit to the development branch, with these files. */
function commit({ github }: World, files?: Record<string, string>) {
	const main = github.branch("main") ?? "";
	const { tree = "" } = github.commits.get(main) ?? {};
	const entries = new Map(github.trees.get(tree));
	for (const [path, content] of Object.entries(files ?? { "x.md": "x" }))
		entries.set(path, { mode: "100644", sha: github.addBlob(content) });
	const { sha } = github.addCommit(github.addTree(entries), [main], "Later");
	github.refs.set("refs/heads/main", sha);
	return sha;
}

it("closes a ticket once the checks pass on the merged commit", async () => {
	const pending = [{ name: "ci", status: "in_progress" }];
	const world = await merged(pending, { "src/other.ts": "// Another merge\n" });
	expect(world.labels()).toEqual(["verifying"]);
	expect(issue(world)?.state).toBe("open");
	world.github.checksOf = () => passed;
	await developed(world);
	expect(world.labels()).toEqual(["completed"]);
	expect(issue(world)).toMatchObject({
		state: "closed",
		state_reason: "completed",
	});
	expect(comments(world).at(-1)).toContain(
		`This ticket is done. After the merge of pull request ${world.pull.number}, the project's check ended without a failure on commit `,
	);
	expect(comments(world).at(-1)).toContain(world.mergeCommit);
	const before = world.github.writes.length;
	await developed(world);
	await world.tell("schedule");
	expect(world.github.writes).toHaveLength(before);
	expect(correctives(world)).toEqual([]);
});

it("keeps a ticket open and tracks the repair when checks fail", async () => {
	const world = await merged(failed);
	expect(world.labels()).toEqual(["ready-for-human"]);
	expect(issue(world)?.state).toBe("open");
	const [corrective, ...others] = correctives(world);
	expect(others).toEqual([]);
	expect(corrective).toMatchObject({
		title: "Repair the development branch: ci",
		labels: [{ name: "needs-triage" }],
	});
	expect(corrective?.body).toContain("> a is 2");
	expect(corrective?.body).toContain("- [ ] `ci` passes");
	expect(corrective?.body).not.toMatch(/#7|@owner/);
	expect(comments(world).join()).toContain(
		`Ticket ${corrective?.number} tracks`,
	);

	// Nothing repeats itself while it stays broken.
	const before = comments(world).length;
	await developed(world);
	await world.tell("schedule");
	expect(correctives(world)).toHaveLength(1);
	expect(comments(world)).toHaveLength(before);

	// A later commit repairs it.
	const sha = commit(world);
	await developed(world);
	expect(issue(world)).toMatchObject({ state: "closed" });
	expect(world.labels()).toEqual(["completed"]);
	const { verifications } = world.records(7);
	expect(verifications).toMatchObject([
		{
			mergeCommit: world.mergeCommit,
			passed: false,
			checks: [{ name: "ci", state: "failed" }],
		},
		{ mergeCommit: world.mergeCommit, commit: sha, passed: true },
	]);
});

it("does not take a commit for a repair that shows less", async () => {
	const world = await merged([...failed, { name: "lint" }]);
	const { github, base, mergeCommit } = world;
	const only = (name: string) => {
		github.checksOf = (sha) => (sha === mergeCommit ? failed : [{ name }]);
	};
	const stays = async () => {
		await developed(world);
		expect(world.labels()).toEqual(["ready-for-human"]);
		expect(issue(world)?.state).toBe("open");
	};
	// It does not contain the merge.
	github.refs.set("refs/heads/main", base);
	await stays();
	// It did not run what failed.
	github.refs.set("refs/heads/main", mergeCommit);
	commit(world);
	only("lint");
	await stays();
	// It took the work back.
	only("ci");
	commit(world, { "src/a.ts": "export const a = 1;\n" });
	await stays();
	// The work is there again, and works.
	commit(world, { "src/a.ts": "export const a = 2;\n" });
	await developed(world);
	expect(world.labels()).toEqual(["completed"]);
});

it("does not close a ticket whose merge is not on the development branch", async () => {
	const world = await published([reviewed(), reviewed()]);
	await world.settle();
	world.merge();
	world.github.refs.set("refs/heads/main", world.base);
	await world.tell("pull_request_target", closed);
	await world.settle();
	expect(world.labels()).toEqual(["ready-for-human"]);
	expect(comments(world).at(-1)).toContain("not on the development branch");
});

it("records everything that fails, also when it fails late", async () => {
	const world = await merged([
		...failed,
		{ name: "test", status: "in_progress" },
	]);
	const { github, mergeCommit } = world;
	expect(world.labels()).toEqual(["verifying"]);
	const results = (...names: string[]) => {
		github.checksOf = (sha) =>
			sha === mergeCommit
				? names.map((name) => ({ name, conclusion: "failure" }))
				: passed;
	};
	results("ci", "test");
	await developed(world);
	expect(correctives(world)).toHaveLength(1);
	expect(correctives(world)[0]?.title).toContain("ci, test");
	// Another one fails when somebody runs the checks again.
	results("ci", "e2e");
	await developed(world);
	expect(correctives(world)).toHaveLength(1);
	expect(world.records(7).verifications).toHaveLength(2);
});

it("goes by a later commit when checks of the merge were stopped", async () => {
	const world = await merged([{ name: "ci", conclusion: "cancelled" }]);
	expect(world.labels()).toEqual(["verifying"]);
	const sha = commit(world);
	await developed(world);
	expect(world.labels()).toEqual(["completed"]);
	expect(world.records(7).verifications).toMatchObject([{ commit: sha }]);
});

it("uses the checks of the pull request also when some are required", async () => {
	const world = await published([reviewed(), reviewed()], {
		autonomyLevel: 3,
		checks: { required: ["ci"] },
	});
	await world.settle();
	const mergeCommit = world.merge();
	world.github.checksOf = (sha) => (sha === mergeCommit ? [] : passed);
	await world.tell("pull_request_target", closed);
	await world.settle();
	expect(world.labels()).toEqual(["completed"]);
});

it("finishes a verification that was interrupted, once", async () => {
	for (const path of ["/issues", "/issues/7/comments"]) {
		const world = await published([reviewed(), reviewed()]);
		await world.settle();
		world.merge();
		world.github.checksOf = () => failed;
		await world.tell("pull_request_target", closed);
		world.github.loseAnswerTo("POST", path);
		await world.settle().catch(() => {});
		await world.tell("schedule");
		expect(correctives(world)).toHaveLength(1);
		expect(
			comments(world).filter((text) => text?.includes("tracks the repair")),
		).toHaveLength(1);
		expect(world.labels()).toEqual(["ready-for-human"]);
	}
});

it("uses the checks of the pull request when a merge added nothing", async () => {
	const world = await merged([]);
	expect(world.labels()).toEqual(["completed"]);
	expect(world.records(7).verifications).toMatchObject([
		{ commit: world.head(), passed: true },
	]);
});

it("asks a human when nothing shows that a merge works", async () => {
	for (const checks of [[], [{ name: "ci", conclusion: "skipped" }]]) {
		const world = await merged(checks, { "src/other.ts": "// Another\n" });
		expect(world.labels()).toEqual(["ready-for-human"]);
		expect(issue(world)?.state).toBe("open");
		expect(comments(world).at(-1)).toContain("Nobody has verified");
		expect(correctives(world)).toEqual([]);
	}
});

it("respects a person who closed the ticket another way", async () => {
	const world = await published([reviewed(), reviewed()]);
	await world.settle();
	world.merge();
	await world.tell("pull_request_target", closed);
	Object.assign(issue(world) ?? {}, {
		state: "closed",
		state_reason: "not_planned",
	});
	await world.settle();
	await world.tell("schedule");
	expect(issue(world)?.state_reason).toBe("not_planned");
	expect(comments(world).join()).not.toContain("This ticket is done");
	// From now on it costs nothing.
	await world.tell("schedule");
	expect(world.github.dispatches).toEqual([]);
});
