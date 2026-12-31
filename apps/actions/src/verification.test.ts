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
	[...github.issues.values()].filter(({ user }) => user.type === "Bot");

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
	expect(corrective?.body).toContain("- [ ] ci passes");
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
	const { github } = world;
	const { sha } = github.addCommit(
		github.commits.get(world.mergeCommit)?.tree ?? "",
		[world.mergeCommit],
		"Repair",
	);
	github.refs.set("refs/heads/main", sha);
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

it("does not take a commit without the merge for its repair", async () => {
	const world = await merged(failed);
	world.github.refs.set("refs/heads/main", world.base);
	await developed(world);
	expect(world.labels()).toEqual(["ready-for-human"]);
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
});
