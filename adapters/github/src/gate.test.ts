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

const annotation = (
	annotation_level: string,
	message: string,
	path = "src/a.ts",
	start_line = 3,
) => ({ annotation_level, message, path, start_line });

it("adds what a failed check points at, the errors first", async () => {
	const { github, head, gate } = setup();
	github.checksOf = () => [
		{
			id: 5,
			name: "test",
			conclusion: "failure",
			output: { title: "Tests", summary: "1 of 9" },
		},
		{ id: 6, name: "lint" },
	];
	github.annotations.set(5, [
		annotation("notice", "Took 9 minutes", ".github", 1),
		annotation("warning", "Unused b", "src/b.ts", 7),
		annotation("failure", "Expected 2, got 3"),
		// GitHub puts what has no place in a file there.
		annotation("failure", "Process completed with exit code 1.", ".github", 9),
	]);
	github.annotations.set(6, [annotation("warning", "Old syntax")]);
	const [failed, passed] = await gate.checks(head, { explain: true });
	expect(failed?.detail).toBe(
		[
			"failure",
			"Tests",
			"error, src/a.ts:3: Expected 2, got 3",
			"error: Process completed with exit code 1.",
			"warning, src/b.ts:7: Unused b",
			"notice: Took 9 minutes",
			"1 of 9",
		].join("\n"),
	);
	expect(passed?.detail).toBe("success");
	const [unasked] = await gate.checks(head);
	expect(unasked?.detail).toBe("failure\nTests\n1 of 9");
});

it("shortens the messages of a check to a fixed length", async () => {
	const { github, head, gate } = setup();
	github.checksOf = () => [{ id: 5, name: "test", conclusion: "failure" }];
	github.annotations.set(5, [
		annotation("warning", "w".repeat(5_000)),
		annotation("failure", "The one error"),
	]);
	const [failed] = await gate.checks(head, { explain: true });
	const messages = failed?.detail.replace("failure\n", "") ?? "";
	expect(messages).toHaveLength(4_000);
	expect(messages).toMatch(/^error, src\/a\.ts:3: The one error\nwarning/);
	expect(messages).toMatch(/w\n\(shortened\)$/);
});

it.each([
	["cannot be read", () => ({ status: 403, body: { message: "No" } })],
	["make no sense", () => ({ status: 200, body: [{ path: 1 }] })],
])("reports a failed check as before if annotations %s", async (_, answer) => {
	const { github, head, gate } = setup();
	github.checksOf = () => [{ name: "test", conclusion: "failure" }];
	github.failures.push(
		...Array(10).fill((request: { path: string }) =>
			request.path.includes("/annotations") ? answer() : undefined,
		),
	);
	expect(await gate.checks(head, { explain: true })).toEqual([
		{ name: "test", state: "failed", detail: "failure" },
	]);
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
