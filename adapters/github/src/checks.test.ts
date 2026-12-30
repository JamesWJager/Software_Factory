import { expect, it } from "vitest";
import { FakeGitHub } from "../../../tests/support/fake-github.js";
import { checkPublisher } from "./checks.js";
import { createClient } from "./client.js";

function setup() {
	const github = new FakeGitHub();
	const { sha: head } = github.addCommit(github.addTree(new Map()), [], "x");
	const checks = checkPublisher(
		createClient({
			transport: github.transport,
			repository: "acme/shop",
			wait: async () => {},
		}),
		{ appId: 22 },
	);
	const check = {
		head,
		name: "review",
		evidence: "review-1",
		decidedAt: "2027-03-10T12:00:00Z",
		conclusion: "success",
		title: "Approved",
		summary: "No findings",
	} as const;
	return { github, checks, check };
}

it("publishes a result on the exact commit it is about", async () => {
	const { github, checks, check } = setup();
	await checks.publish(check);
	expect(github.checkRuns).toMatchObject([
		{
			name: "Factory / review",
			head_sha: check.head,
			external_id: "review-1",
			status: "completed",
			conclusion: "success",
			output: { title: "Approved", summary: "No findings" },
		},
	]);
	await expect(
		checks.publish({ ...check, head: "f".repeat(40) }),
	).rejects.toMatchObject({ kind: "invalid" });
	await expect(checks.publish({ ...check, head: "main" })).rejects.toThrow(
		"exact commit",
	);
});

it("publishes the same evidence once", async () => {
	const { github, checks, check } = setup();
	github.loseAnswerTo("POST", "/check-runs");
	await expect(checks.publish(check)).rejects.toThrow();
	await checks.publish(check);
	expect(github.checkRuns).toHaveLength(1);
	const before = github.writes.length;
	await checks.publish(check);
	expect(github.writes).toHaveLength(before);
});

it("keeps earlier evidence and shows the newer result", async () => {
	const { github, checks, check } = setup();
	github.pageSize = 1;
	await checks.publish(check);
	await checks.publish({
		...check,
		evidence: "review-2",
		decidedAt: "2027-03-10T13:00:00Z",
		conclusion: "failure",
	});
	expect(github.checkRuns.map((run) => run.conclusion)).toEqual([
		"success",
		"failure",
	]);
	// A repeated older delivery must not become the newest result again.
	await checks.publish(check);
	expect(github.checkRuns).toHaveLength(2);
});

it("does not take a check of another App for its own", async () => {
	const { github, checks, check } = setup();
	await checks.publish(check);
	Object.assign(github.checkRuns[0] ?? {}, { app: { id: 99 } });
	await checks.publish(check);
	expect(github.checkRuns).toHaveLength(2);
});

it("refuses to change what a piece of evidence concluded", async () => {
	const { checks, check } = setup();
	await checks.publish(check);
	await expect(
		checks.publish({ ...check, conclusion: "failure" }),
	).rejects.toThrow("review-1 already concluded success");
});

it("does not let a late retry hide a newer decision", async () => {
	const { github, checks, check } = setup();
	github.breakNext("POST", "/check-runs");
	await expect(checks.publish(check)).rejects.toThrow();
	await checks.publish({
		...check,
		evidence: "review-2",
		decidedAt: "2027-03-10T13:00:00Z",
		conclusion: "failure",
	});
	await checks.publish(check);
	expect(github.checkRuns.map((run) => run.conclusion)).toEqual(["failure"]);
});
