import { expect, it } from "vitest";
import { app, FakeGitHub } from "../../../tests/support/fake-github.js";
import { permitted } from "../../../tests/support/permitted.js";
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
	/** A tracker for a project that names Apps to pass on an authorization. */
	const trust = (viaApps: number[]) => issueTracker(client, app.login, viaApps);
	return { github, tracker: issueTracker(client, app.login), trust };
}
const helper = { id: 33, slug: "helper" };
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
		states: ["in-review"],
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
	[[], []],
	[["bug"], []],
	[
		["in-review", "blocked"],
		["in-review", "blocked"],
	],
	[["In-Review"], ["in-review"]],
])("reads the state from labels %j as %j", async (names, states) => {
	const { github, tracker } = setup();
	github.addIssue(7, { labels: names.map((name) => ({ name })) });
	expect((await tracker.read(7)).states).toEqual(states);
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

it.each([
	["Blocked by: #3 and #4", [3, 4]],
	["- Blocked by: #3\n- Related: #5", [3]],
	["**Blocked by:** #3,\n#4\n\nSee #5", [3, 4]],
	["**Blocked by**\n\n- #3\n\n- #4\n\nSee #5", [3, 4]],
	["## Blocked by\n\n- #3\n\n- #4 for its schema\n\n### Notes\n#5", [3, 4]],
	["## Blocked by\r\n\r\nNone\r\n\r\n## See\r\n#5", []],
	["Blocked by https://github.com/Acme/Shop/issues/3.", [3]],
	["Blocked by: acme/shop#3, #3", [3]],
	["Blocked by: #3\n\nLater text\n\nBlocked by: #4", [3, 4]],
	["This was never blocked by #3", []],
])("reads the prerequisites in %j", async (body, tickets) => {
	const { github, tracker } = setup();
	for (const number of [3, 4, 5]) github.addIssue(number);
	github.addIssue(7, { body });
	expect(await tracker.openBlockers(7)).toEqual(tickets);
});

it("keeps tickets of other repositories apart from its own", async () => {
	const { github, tracker } = setup();
	github.addIssue(3);
	const other = (number: number, reason?: "completed") =>
		github.issueLike(number, {
			id: 9000 + number,
			repository_url: "https://api.github.com/repos/acme/other",
			...(reason && { state: "closed", state_reason: reason }),
		});
	github.addIssue(7, {
		body: "Blocked by: #3, acme/other#3, acme/other#5, https://github.com/acme/third/issues/1",
	});
	github.blockersElsewhere.set(7, [other(3, "completed"), other(4)]);
	expect(await tracker.openBlockers(7)).toEqual([
		3,
		"acme/other#4",
		"acme/other#5",
		"acme/third#1",
	]);
	await tracker.addBlocker(7, 3);
	expect(github.blockers.get(7)).toEqual([3]);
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
	expect(await tracker.authorization(7)).toEqual({
		authorizedBy: "dev",
		grant: expect.any(String),
		at: github.now,
	});
});

it("accepts a role an organization based on write access", async () => {
	const { github, tracker } = setup();
	github.addIssue(7);
	github.permissions.set("dev", "write");
	github.customRoles.set("dev", "Senior engineer");
	github.label(7, "ready-for-agent", "dev");
	expect(await tracker.authorization(7)).toEqual({
		authorizedBy: "dev",
		grant: expect.any(String),
		at: github.now,
	});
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
		"an App labeled it with the owner's token",
		(github: FakeGitHub) =>
			github.label(7, "ready-for-agent", "owner", "labeled", helper),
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

it("accepts an authorization that a named App passed on", async () => {
	const { github, trust } = setup();
	github.addIssue(7);
	github.label(7, "ready-for-agent", "owner", "labeled", helper);
	expect(await trust([99, helper.id]).authorization(7)).toEqual({
		authorizedBy: "owner",
		authorizedVia: "helper (33)",
		grant: expect.any(String),
		at: github.now,
	});
	// By hand, no App is named.
	github.label(7, "ready-for-agent", "owner");
	expect(await trust([helper.id]).authorization(7)).not.toHaveProperty(
		"authorizedVia",
	);
});

it.each<[string, (github: FakeGitHub) => void]>([
	[
		"another App passed it on, whatever it calls itself",
		(github) =>
			github.label(7, "ready-for-agent", "owner", "labeled", {
				id: 99,
				slug: helper.slug,
			}),
	],
	[
		"the person behind the App has no write access",
		(github) =>
			github.label(7, "ready-for-agent", "reporter", "labeled", helper),
	],
	[
		"the App did it in its own name",
		(github) => {
			github.permissions.set("helper[bot]", "admin");
			const bot = { login: "helper[bot]", type: "Bot" };
			github.label(7, "ready-for-agent", bot, "labeled", helper);
		},
	],
	[
		"GitHub does not say which App it was",
		(github) =>
			github.label(7, "ready-for-agent", "owner", "labeled", {
				id: null,
				slug: null,
			} as unknown as typeof helper),
	],
	[
		"the App took the label off again",
		(github) => {
			github.label(7, "ready-for-agent", "owner", "labeled", helper);
			github.label(7, "ready-for-agent", "owner", "unlabeled", helper);
		},
	],
])("trusts one App and still finds no authorization when %s", async (_case, arrange) => {
	const { github, trust } = setup();
	github.addIssue(7);
	arrange(github);
	expect(await trust([helper.id]).authorization(7)).toBeUndefined();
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

it("keeps one comment up to date instead of writing another", async () => {
	const { github, tracker } = setup();
	github.addIssue(7);
	const writes = () => github.requests.filter(({ method }) => method !== "GET");
	await tracker.commentInPlace(7, "cost", "It cost $1.");
	await tracker.commentOnce(7, "cost-of-waiting", "Something else");
	await tracker.commentInPlace(7, "cost", "It cost $2, says @owner.");
	expect(github.comments.get(7)?.map(({ body }) => body)).toEqual([
		"<!-- factory:cost -->\nIt cost $2, says @\u200bowner.",
		"<!-- factory:cost-of-waiting -->\nSomething else",
	]);
	expect(writes()).toHaveLength(3);
	// Nothing new to say, so GitHub does not show it as edited.
	await tracker.commentInPlace(7, "cost", "It cost $2, says @owner.");
	expect(writes()).toHaveLength(3);
});

it("does not change a comment that somebody else wrote", async () => {
	const { github, tracker } = setup();
	github.addIssue(7);
	await tracker.commentInPlace(7, "cost", "It cost $1.");
	const [own] = github.comments.get(7) ?? [];
	if (!own) throw Error("Expected a comment");
	const copy = { ...own, user: { login: "reporter", type: "User" } };
	github.comments.set(7, [copy]);
	await tracker.commentInPlace(7, "cost", "It cost $2.");
	expect(github.comments.get(7)).toHaveLength(2);
	expect(copy.body).toContain("$1");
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

it("does not overrule someone who closed the ticket as not planned", async () => {
	const { github, tracker } = setup();
	github.addIssue(7, { state: "closed", state_reason: "not_planned" });
	await tracker.close(7);
	expect(github.writes).toEqual([]);
	expect(github.issues.get(7)?.state_reason).toBe("not_planned");
});

it("keeps one ticket of its own for the same reason", async () => {
	const { github, tracker } = setup();
	const wanted = {
		kind: "corrective",
		keys: ["a", "b"],
		title: "Repair #7",
		body: "@x",
	};
	const { number, isNew } = await tracker.openOnce(wanted);
	expect(isNew).toBe(true);
	expect(github.issues.get(number)).toMatchObject({
		title: "Repair #\u200b7",
		labels: [{ name: "needs-triage" }],
	});
	expect(await tracker.openOnce(wanted)).toEqual({ number, isNew: false });
	expect(await tracker.openOnce({ ...wanted, keys: ["b", "c"] })).toEqual({
		number,
		isNew: false,
	});
	// Another reason, and one that somebody else only claims to track.
	github.addIssue(9, { body: "<!-- factory:corrective other -->" });
	const other = await tracker.openOnce({ ...wanted, keys: ["other"] });
	expect(other).toMatchObject({ isNew: true });
	// Once it is closed, the same problem needs a new one.
	await tracker.close(number);
	expect((await tracker.openOnce(wanted)).isNew).toBe(true);
});

it("ends with one ticket when two processes open it at once", async () => {
	const { github, tracker } = setup();
	const wanted = {
		kind: "corrective",
		keys: ["a", "b"],
		title: "Repair",
		body: "x",
	};
	github.beforeNext("POST", "/issues", async () => {
		await tracker.openOnce(wanted);
	});
	const { number, isNew } = await tracker.openOnce(wanted);
	expect(isNew).toBe(false);
	const mine = [...github.issues.values()].filter(
		({ title }) => title === "Repair",
	);
	expect(mine).toHaveLength(2);
	expect(mine.filter(({ state }) => state === "open")).toMatchObject([
		{ number },
	]);
});

it("lists the open tickets, not every issue", async () => {
	const { github, tracker } = setup();
	const labels = [{ name: "needs-triage" }];
	github.addIssue(1, { labels });
	github.addIssue(2);
	github.addIssue(3, { labels, pull_request: {} });
	github.addIssue(4, { labels, state: "closed" });
	expect(await tracker.open()).toEqual([1]);
});

it("notices an answer to its last question, but not its own words", async () => {
	const { github, tracker } = setup();
	github.addIssue(7);
	const say = (login: string, type: "User" | "Bot") =>
		github.comments
			.get(7)
			?.push({ id: 1, body: "Euro", user: { login, type } });
	expect(await tracker.hasReply(7, "ask")).toBe(false);
	await tracker.commentOnce(7, "ask-1", "Which currency?");
	await tracker.commentOnce(7, "notice-1", "Waiting");
	say("ci[bot]", "Bot");
	say("stranger", "User");
	expect(await tracker.hasReply(7, "ask")).toBe(false);
	say("reporter", "User");
	expect(await tracker.hasReply(7, "ask")).toBe(true);
	await tracker.commentOnce(7, "ask-2", "Which color?");
	expect(await tracker.hasReply(7, "ask")).toBe(false);
	say("owner", "User");
	expect(await tracker.hasReply(7, "ask")).toBe(true);
});

it("tells one authorization from the next", async () => {
	const { github, tracker } = setup();
	github.addIssue(7);
	github.label(7, "ready-for-agent", "owner");
	const first = await tracker.authorization(7);
	expect(await tracker.authorization(7)).toEqual(first);
	github.label(7, "ready-for-agent", "owner", "unlabeled");
	github.label(7, "ready-for-agent", "owner");
	expect((await tracker.authorization(7))?.grant).not.toBe(first?.grant);
});

it("holds a ticket back for a pull request that its token cannot read", async () => {
	const github = new FakeGitHub();
	const client = createClient({
		transport: permitted(github, "manage-tickets"),
		repository: "acme/shop",
		wait: async () => {},
	});
	github.addIssue(7, { body: "Blocked by #9" });
	github.pulls.set(9, {} as never);
	const tracker = issueTracker(client, app.login);
	expect(await tracker.openBlockers(7)).toEqual([9]);
});

it("checks further prerequisites that are not on the ticket", async () => {
	const { github, tracker } = setup();
	github.addIssue(3);
	github.addIssue(4, { state: "closed", state_reason: "completed" });
	github.addIssue(7);
	expect(await tracker.openBlockers(7, [3, 4, "acme/other#1"])).toEqual([
		3,
		"acme/other#1",
	]);
});
