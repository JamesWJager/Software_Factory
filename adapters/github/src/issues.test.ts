import { expect, it } from "vitest";
import { app, FakeGitHub } from "../../../tests/support/fake-github.js";
import { createClient } from "./client.js";
import { issueTracker } from "./issues.js";

function setup() {
	const github = new FakeGitHub();
	const client = createClient({
		transport: github.transport,
		repository: "acme/shop",
		wait: async () => {},
		now: () => new Date(),
	});
	return { github, tracker: issueTracker(client, app.login) };
}
const labels = (github: FakeGitHub, number = 7) =>
	github.issues.get(number)?.labels.map((label) => label.name);

it("reads a ticket with its state", async () => {
	const { github, tracker } = setup();
	github.addIssue(7, {
		title: "Fix it",
		body: null,
		labels: [{ name: "bug" }, { name: "in-review" }],
	});
	expect(await tracker.read(7)).toEqual({
		number: 7,
		title: "Fix it",
		body: "",
		author: "reporter",
		open: true,
		completed: false,
		state: "in-review",
		contentDigest: expect.stringMatching(/^[a-f0-9]{64}$/),
	});
});

it("notices when the words of a ticket change", async () => {
	const { github, tracker } = setup();
	const issue = github.addIssue(7);
	const { contentDigest } = await tracker.read(7);
	issue.labels.push({ name: "bug" });
	expect((await tracker.read(7)).contentDigest).toBe(contentDigest);
	issue.body = "Do something else";
	expect((await tracker.read(7)).contentDigest).not.toBe(contentDigest);
});

it.each([
	[[], undefined],
	[["bug"], undefined],
	[["in-review", "blocked"], "conflicting"],
	[["In-Review"], "in-review"],
])("reads the state from labels %j as %s", async (names, state) => {
	const { github, tracker } = setup();
	github.addIssue(7, { labels: names.map((name) => ({ name })) });
	expect((await tracker.read(7)).state).toBe(state);
});

it("refuses a pull request where a ticket is expected", async () => {
	const { github, tracker } = setup();
	github.addIssue(7, { pull_request: {} });
	await expect(tracker.read(7)).rejects.toThrow("#7 is a pull request");
});

it("changes the state label and keeps every other label", async () => {
	const { github, tracker } = setup();
	github.addIssue(7, {
		labels: [{ name: "bug" }, { name: "in-review" }, { name: "Blocked" }],
	});
	await tracker.setState(7, "needs-rework");
	expect(labels(github)).toEqual(["bug", "needs-rework"]);
	const before = github.writes.length;
	await tracker.setState(7, "needs-rework");
	expect(github.writes).toHaveLength(before);
});

it("never leaves a ticket without a state when a change is interrupted", async () => {
	const { github, tracker } = setup();
	github.addIssue(7, { labels: [{ name: "in-review" }] });
	const pass = () => undefined;
	github.failures.push(pass, pass, () => ({
		status: 500,
		headers: {},
		body: {},
	}));
	await expect(tracker.setState(7, "needs-rework")).rejects.toThrow();
	expect(labels(github)).toEqual(["in-review", "needs-rework"]);
	await tracker.setState(7, "needs-rework");
	expect(labels(github)).toEqual(["needs-rework"]);
});

it("lists only prerequisites that are not completed", async () => {
	const { github, tracker } = setup();
	github.addIssue(3, { state: "closed", state_reason: "completed" });
	github.addIssue(4, { state: "closed", state_reason: "not_planned" });
	github.addIssue(5);
	github.addIssue(6);
	github.addIssue(7, { body: "Text\n\n## Blocked by\n#3, #5\n\n## Notes\n#6" });
	github.blockers.set(7, [3, 4]);
	expect(await tracker.openBlockers(7)).toEqual([4, 5]);
});

it("reads prerequisites from the text when GitHub offers no dependencies", async () => {
	const { github, tracker } = setup();
	github.addIssue(3);
	github.addIssue(7, { body: "Blocked by: #3, #7" });
	const missing = () => ({ status: 404, headers: {}, body: {} });
	github.failures.push(missing);
	expect(await tracker.openBlockers(7)).toEqual([3]);
});

it("treats a prerequisite it cannot read as open", async () => {
	const { github, tracker } = setup();
	github.addIssue(7, { body: "Blocked by: #404" });
	expect(await tracker.openBlockers(7)).toEqual([404]);
});

it("adds a prerequisite once", async () => {
	const { github, tracker } = setup();
	github.addIssue(3);
	github.addIssue(7);
	await tracker.addBlocker(7, 3);
	await tracker.addBlocker(7, 3);
	expect(github.blockers.get(7)).toEqual([3]);
	await expect(tracker.addBlocker(7, 7)).rejects.toThrow("cannot block itself");
});

it.each([
	"admin",
	"maintain",
	"write",
])("accepts authorization by someone with %s access", async (permission) => {
	const { github, tracker } = setup();
	github.addIssue(7);
	github.permissions.set("dev", permission);
	github.label(7, "ready-for-agent", "dev");
	expect(await tracker.authorization(7)).toEqual({ authorizedBy: "dev" });
});

it.each([
	["nobody labeled it", () => {}],
	[
		"the label was only in the issue form",
		(github: FakeGitHub) =>
			void github.issues.get(7)?.labels.push({ name: "ready-for-agent" }),
	],
	[
		"an outsider labeled it",
		(github: FakeGitHub) => github.label(7, "ready-for-agent", "reporter"),
	],
	[
		"someone with triage access labeled it",
		(github: FakeGitHub) => {
			github.permissions.set("triager", "triage");
			github.label(7, "ready-for-agent", "triager");
		},
	],
	[
		"an App labeled it",
		(github: FakeGitHub) => {
			github.permissions.set("other[bot]", "admin");
			github.label(7, "ready-for-agent", { login: "other[bot]", type: "Bot" });
		},
	],
	[
		"an outsider labeled it again after the owner",
		(github: FakeGitHub) => {
			github.label(7, "ready-for-agent", "owner");
			github.label(7, "ready-for-agent", "owner", "unlabeled");
			github.label(7, "ready-for-agent", "reporter");
		},
	],
	[
		"the owner took the label off",
		(github: FakeGitHub) => {
			github.label(7, "ready-for-agent", "owner");
			github.label(7, "ready-for-agent", "owner", "unlabeled");
		},
	],
	[
		"the ticket is closed",
		(github: FakeGitHub) => {
			github.label(7, "ready-for-agent", "owner");
			Object.assign(github.issues.get(7) ?? {}, { state: "closed" });
		},
	],
])("finds no authorization when %s", async (_case, arrange) => {
	const { github, tracker } = setup();
	github.addIssue(7);
	arrange(github);
	expect(await tracker.authorization(7)).toBeUndefined();
});

it("does not guess about authorization when GitHub fails", async () => {
	const { github, tracker } = setup();
	github.addIssue(7);
	github.label(7, "ready-for-agent", "owner");
	const pass = () => undefined;
	github.failures.push(pass, pass, () => ({
		status: 403,
		headers: {},
		body: {},
	}));
	await expect(tracker.authorization(7)).rejects.toMatchObject({
		kind: "forbidden",
	});
});

it("says a thing once, however often it is told to", async () => {
	const { github, tracker } = setup();
	github.addIssue(7);
	await tracker.commentOnce(7, "question-1", "Which currency?");
	await tracker.commentOnce(7, "question-1", "Which currency?");
	await tracker.commentOnce(7, "question-2", "Which color?");
	expect(github.comments.get(7)).toHaveLength(2);
	expect(github.comments.get(7)?.[0]?.body).toContain("Which currency?");
});

it("does not take someone else's comment for its own", async () => {
	const { github, tracker } = setup();
	github.addIssue(7);
	await tracker.commentOnce(7, "question-1", "Which currency?");
	const [own] = github.comments.get(7) ?? [];
	if (!own) throw Error("Expected a comment");
	github.comments.set(7, [
		{ ...own, user: { login: "reporter", type: "User" } },
	]);
	await tracker.commentOnce(7, "question-1", "Which currency?");
	expect(github.comments.get(7)).toHaveLength(2);
});

it("closes a ticket as completed, once", async () => {
	const { github, tracker } = setup();
	github.addIssue(7);
	await tracker.close(7);
	expect(github.issues.get(7)).toMatchObject({
		state: "closed",
		state_reason: "completed",
	});
	const before = github.writes.length;
	await tracker.close(7);
	expect(github.writes).toHaveLength(before);
});
