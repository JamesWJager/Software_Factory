import { expect, it, vi } from "vitest";
import { FakeGitHub } from "../../../tests/support/fake-github.js";
import { createClient } from "./client.js";
import { gateReader } from "./gate.js";

function setup() {
	const github = new FakeGitHub();
	const { sha: head } = github.addCommit(github.addTree(new Map()), [], "x");
	const wait = vi.fn(async () => {});
	const { transport, repository } = github;
	const client = createClient({ transport, repository, wait });
	return { github, head, wait, gate: gateReader(client, { apps: [11, 22] }) };
}

it("reads the latest results of a project's own checks", async () => {
	const { github, head, gate, wait } = setup();
	github.checksOf = () => [
		{ name: "test", conclusion: "timed_out", output: { title: "Too slow" } },
		{ name: "lint", conclusion: "skipped" },
		{ name: "deploy", conclusion: "cancelled" },
		{ name: "e2e", status: "queued" },
		{ name: "Factory / review", app: { id: 22, slug: "x" } },
		{ name: "Software Factory / decide", conclusion: "failure" },
		// Another App cannot hide its failure behind the factory's name.
		{
			name: "Software Factory / x",
			conclusion: "failure",
			app: { id: 5, slug: "other" },
		},
	];
	github.statuses.push(
		{ context: "deploy", state: "error" },
		{ context: "docs", state: "success" },
	);
	expect(await gate.checks(head)).toEqual([
		{ name: "test", state: "failed", detail: "timed_out\nToo slow" },
		{ name: "lint", state: "skipped", detail: "skipped" },
		{ name: "deploy", state: "stopped", detail: "cancelled" },
		{ name: "e2e", state: "pending", detail: "" },
		{ name: "Software Factory / x", state: "failed", detail: "failure" },
		{ name: "deploy", state: "failed", detail: "" },
		{ name: "docs", state: "passed", detail: "" },
	]);
	expect(wait).not.toHaveBeenCalled();
});

it("gives checks a moment to appear", async () => {
	const { github, head, gate, wait } = setup();
	github.checksOf = () => [];
	wait.mockImplementation(async () => {
		github.checksOf = () => [{ name: "ci" }];
	});
	expect(await gate.checks(head)).toEqual([]);
	expect(await gate.checks(head, { isNew: true })).toHaveLength(1);
});

it("goes by the last decision of each person with write access", async () => {
	const { github, head, gate } = setup();
	const review = (login: string, state: string, commit = head) =>
		[login, state, commit] as const;
	const decide = (...reviews: ReturnType<typeof review>[]) => {
		github.reviews.clear();
		for (const [login, state, commit] of reviews)
			github.review(1, state, commit, { login, type: "User" });
		return gate.people(1, head);
	};
	github.permissions.set("dev", "write").set("guest", "read");
	expect(
		await decide(
			review("owner", "CHANGES_REQUESTED"),
			review("owner", "APPROVED"),
			// A comment leaves the decision as it is.
			review("owner", "COMMENTED"),
			review("dev", "CHANGES_REQUESTED", "0".repeat(40)),
			review("guest", "CHANGES_REQUESTED"),
		),
	).toEqual({ approvedBy: "owner", objections: ["dev"] });
	expect(
		await decide(
			review("dev", "APPROVED"),
			review("dev", "DISMISSED"),
			review("guest", "APPROVED"),
			review("owner", "APPROVED", "0".repeat(40)),
		),
	).toEqual({ approvedBy: undefined, objections: [] });
});

it("counts no approval from before the commit was pushed", async () => {
	const { github, head, gate } = setup();
	const pushed = github.now.toISOString();
	// GitHub moved these along when somebody merged the default branch.
	for (const submitted of ["2027-03-10T11:59:59Z", pushed, undefined, "x"]) {
		github.review(1, "APPROVED", head);
		Object.assign(github.reviews.get(1)?.at(-1) ?? {}, {
			submitted_at: submitted,
		});
		expect((await gate.people(1, head)).approvedBy).toBeUndefined();
	}
	github.review(1, "APPROVED", head);
	expect((await gate.people(1, head)).approvedBy).toBe("owner");
	// Without GitHub's word on when it was pushed, a person has to look again.
	github.pushedAt.clear();
	expect((await gate.people(1, head)).approvedBy).toBeUndefined();
});
