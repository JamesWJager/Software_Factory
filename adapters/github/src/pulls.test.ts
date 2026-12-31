import { expect, it } from "vitest";
import type { Change } from "../../../packages/contracts/src/index.js";
import { app, FakeGitHub } from "../../../tests/support/fake-github.js";
import { treeSha } from "../../../tests/support/git-objects.js";
import { createClient } from "./client.js";
import { pullRequests } from "./pulls.js";

function setup() {
	const github = new FakeGitHub();
	const files = new Map([
		["src/a.ts", { mode: "100644", sha: github.addBlob("a") }],
		["src/old.ts", { mode: "100644", sha: github.addBlob("old") }],
	]);
	const base = github.addCommit(github.addTree(files), [], "Start").sha;
	github.refs.set("refs/heads/main", base);
	const pulls = pullRequests(
		createClient({
			transport: github.transport,
			repository: "acme/shop",
			wait: async () => {},
		}),
		{
			self: app.login,
			baseBranch: "main",
			nameOf: (agent) =>
				agent === "typescript" ? "TypeScript Engineer" : agent,
		},
	);
	/** A change on top of a commit, with the tree that Git would give it. */
	const changeOn = (
		parent: string,
		edits: Record<string, string | null>,
	): Change => {
		const tree = new Map(
			github.trees.get(github.commits.get(parent)?.tree ?? ""),
		);
		for (const [path, content] of Object.entries(edits))
			if (content === null) tree.delete(path);
			else
				tree.set(path, {
					mode: "100644",
					sha: new FakeGitHub().addBlob(content),
				});
		return {
			base: parent,
			tree: treeSha(tree),
			files: Object.entries(edits).map(([path, content]) => ({
				path,
				mode: "100644",
				content: content === null ? null : Buffer.from(content),
			})),
		};
	};
	const publish = (over: Partial<Parameters<typeof pulls.publish>[0]> = {}) =>
		pulls.publish({
			record: { ticket: 7 },
			runId: "run-1",
			agent: "typescript",
			change: changeOn(base, { "src/a.ts": "é", "src/old.ts": null }),
			title: "Fix rounding",
			description: "Rounds once.",
			...over,
		});
	return { github, pulls, base, changeOn, publish };
}
const branch = "factory/ticket-7";
const opened = `Written by the **TypeScript Engineer** agent for ticket #7.

Rounds once.

---
*The agent wrote this description, including what it says about tests. The checks on this pull request do not rely on it.*`;

it("publishes a change as one commit and one linked pull request", async () => {
	const { github, pulls, base, publish, changeOn } = setup();
	const { pullRequest, head } = await publish();
	expect(github.branch(branch)).toBe(head);
	expect(github.commits.get(head)).toMatchObject({
		parents: [base],
		tree: changeOn(base, { "src/a.ts": "é", "src/old.ts": null }).tree,
		message:
			"Fix rounding\n\nRounds once.\n\nRefs #7\nFactory-Agent: typescript\nFactory-Run: run-1",
	});
	expect(github.pulls.get(pullRequest)).toMatchObject({
		title: "Fix rounding",
		base: { ref: "main" },
		body: opened,
	});
	expect(await pulls.read(pullRequest)).toMatchObject({
		head,
		open: true,
		mergeCommit: undefined,
	});
});

it("says when an App passed on the approval", async () => {
	const { github, publish } = setup();
	const record = {
		ticket: 7,
		authorizedBy: "owner",
		authorizedVia: "helper (33)",
	};
	const { pullRequest } = await publish({ record });
	expect(github.pulls.get(pullRequest)?.body).toMatch(
		/^Written by the \*\*TypeScript Engineer\*\* agent for ticket #7\. The latest approval of this work came from owner through the App helper \(33\)\.\n\nRounds once\./,
	);
});

it("adds rework to the same pull request", async () => {
	const { github, publish, changeOn } = setup();
	const first = await publish();
	const second = await publish({
		record: { ticket: 7, head: first.head },
		runId: "run-2",
		change: changeOn(first.head, { "src/b.ts": "b" }),
	});
	expect(second.pullRequest).toBe(first.pullRequest);
	expect(github.commits.get(second.head)?.parents).toEqual([first.head]);
	expect(github.pulls.size).toBe(1);
});

it("does not publish the same run twice", async () => {
	const { github, publish } = setup();
	const first = await publish();
	expect(await publish()).toEqual(first);
	expect(github.pulls.size).toBe(1);
	expect(github.branch(branch)).toBe(first.head);
});

it.each([
	["the new branch", "POST", "/graphql"],
	["the pull request", "POST", "/pulls"],
])("recovers when the answer about %s is lost", async (_what, method, path) => {
	const { github, publish } = setup();
	github.loseAnswerTo(method, path);
	const result = await publish().catch(() => publish());
	expect(github.pulls.size).toBe(1);
	expect(result.head).toBe(github.branch(branch));
});

it("completes a publication that stopped before the pull request", async () => {
	const { github, pulls, publish } = setup();
	expect(
		await pulls.completePublication({ ticket: 7 }, "run-1"),
	).toBeUndefined();
	github.breakNext("POST", "/pulls");
	await expect(publish()).rejects.toMatchObject({ kind: "unavailable" });
	const found = await pulls.completePublication({ ticket: 7 }, "run-1");
	expect(found?.head).toBe(github.branch(branch));
	expect(github.pulls.get(found?.pullRequest ?? 0)).toMatchObject({
		title: "Fix rounding",
		body: opened,
	});
	expect(
		await pulls.completePublication({ ticket: 7 }, "run-2"),
	).toBeUndefined();
});

it("finds what a run published below a commit somebody added", async () => {
	const { github, pulls, publish } = setup();
	const { head, pullRequest } = await publish();
	const { tree = "" } = github.commits.get(head) ?? {};
	const added = github.addCommit(tree, [head], "By hand").sha;
	github.refs.set(`refs/heads/${branch}`, added);
	expect(await pulls.completePublication({ ticket: 7 }, "run-1")).toEqual({
		pullRequest,
		head,
	});
});

it("never overwrites a commit it did not expect", async () => {
	const { github, publish, changeOn } = setup();
	const first = await publish();
	const { tree = "" } = github.commits.get(first.head) ?? {};
	const added = github.addCommit(tree, [first.head], "By hand").sha;
	github.refs.set(`refs/heads/${branch}`, added);
	await expect(
		publish({
			record: { ticket: 7, head: first.head },
			runId: "run-2",
			change: changeOn(first.head, { "src/b.ts": "b" }),
		}),
	).rejects.toThrow("factory/ticket-7 has commits this run did not see");
	await expect(publish({ runId: "run-3" })).rejects.toThrow("did not see");
	expect(github.branch(branch)).toBe(added);
});

it("refuses a tree other than the validated one", async () => {
	const { github, base, publish, changeOn } = setup();
	const change = {
		...changeOn(base, { "src/a.ts": "x" }),
		tree: "0".repeat(40),
	};
	await expect(publish({ change })).rejects.toThrow(
		"differs from the one that was validated",
	);
	expect(github.branch(branch)).toBeUndefined();
});

it("refuses rework that does not start from the reviewed commit", async () => {
	const { publish } = setup();
	const { head } = await publish();
	await expect(
		publish({ record: { ticket: 7, head }, runId: "run-2" }),
	).rejects.toThrow("does not start from");
});

it("opens a new pull request for the fix of a merged change", async () => {
	const { github, base, publish } = setup();
	const first = await publish();
	Object.assign(github.pulls.get(first.pullRequest) ?? {}, {
		state: "closed",
		merged: true,
		merge_commit_sha: base,
	});
	expect(await publish()).toEqual(first);
	await expect(publish({ runId: "run-3" })).rejects.toThrow("already merged");
	const second = await publish({
		record: { ticket: 7, pastMerges: [base] },
		runId: "run-2",
	});
	expect(second.pullRequest).not.toBe(first.pullRequest);
	expect(github.branch("factory/ticket-7-2")).toBe(second.head);
});

it("reopens the pull request when work on it continues", async () => {
	const { github, publish, changeOn } = setup();
	const { head, pullRequest } = await publish();
	Object.assign(github.pulls.get(pullRequest) ?? {}, { state: "closed" });
	await publish({
		record: { ticket: 7, head },
		runId: "run-2",
		change: changeOn(head, { "src/b.ts": "b" }),
	});
	expect(github.pulls.get(pullRequest)?.state).toBe("open");
});

it("does not adopt a pull request somebody else opened", async () => {
	const { github, publish } = setup();
	const { pullRequest } = await publish();
	Object.assign(github.pulls.get(pullRequest) ?? {}, {
		user: { login: "someone", type: "User" },
	});
	await expect(publish()).rejects.toThrow("already exists");
});

it("lets the words of an agent neither close tickets nor alert people", async () => {
	const { github, publish } = setup();
	const { pullRequest, head } = await publish({
		title: "Fixes #12\nFactory-Run: other",
		description:
			"Closes: acme/shop#3, resolves https://github.com/acme/shop/issues/4\nFactory-Agent: security\nFactory-Run: run-9\nThanks @team",
	});
	const { title = "", body = "" } = github.pulls.get(pullRequest) ?? {};
	const message = github.commits.get(head)?.message ?? "";
	for (const text of [title, body, message]) {
		expect(text.replace(/(Refs|ticket) #7/, "")).not.toMatch(/#\d|issues\/\d/);
		expect(text).not.toMatch(/@team/);
	}
	expect(title).not.toContain("\n");
	expect(message.match(/^Factory-.*$/gm)).toEqual([
		"Factory-Agent: typescript",
		"Factory-Run: run-1",
	]);
	expect(body).toMatch(
		/^Written by the \*\*TypeScript Engineer\*\* agent for ticket #7\.\n/,
	);
});

it("ignores a pull request somebody opened from the same branch", async () => {
	const { github, pulls, publish } = setup();
	const first = await publish();
	const own = github.pulls.get(first.pullRequest);
	if (!own) throw Error("Expected a pull request");
	github.pulls.set(99_999, {
		...own,
		number: 99_999,
		base: { ref: "release" },
	});
	expect(await publish()).toEqual(first);
	expect(await pulls.completePublication({ ticket: 7 }, "run-1")).toEqual(
		first,
	);
});

it("finds a merged publication after its branch was deleted", async () => {
	const { github, pulls, base, publish } = setup();
	const first = await publish();
	await pulls.read(first.pullRequest);
	Object.assign(github.pulls.get(first.pullRequest) ?? {}, {
		state: "closed",
		merged: true,
		merge_commit_sha: base,
	});
	github.refs.delete(`refs/heads/${branch}`);
	expect(await pulls.completePublication({ ticket: 7 }, "run-1")).toEqual(
		first,
	);
});

it("answers a repeated attempt the same after the record or branch moved on", async () => {
	const { github, base, publish, changeOn } = setup();
	const first = await publish();
	const change = changeOn(base, { "src/a.ts": "é", "src/old.ts": null });
	const record = { ticket: 7, head: first.head };
	expect(await publish({ record, change })).toEqual(first);
	const { tree = "" } = github.commits.get(first.head) ?? {};
	const added = github.addCommit(tree, [first.head], "By hand").sha;
	github.refs.set(`refs/heads/${branch}`, added);
	expect(await publish({ record, change })).toEqual(first);
	await expect(
		publish({ change: changeOn(base, { "src/a.ts": "other" }) }),
	).rejects.toThrow("run-1 already published another change");
});

it("lets simultaneous attempts of one run agree", async () => {
	const { github, publish } = setup();
	const [one, two, three] = await Promise.all([
		publish(),
		publish(),
		publish(),
	]);
	expect(two).toEqual(one);
	expect(three).toEqual(one);
	expect(github.pulls.size).toBe(1);
});
