import { expect, it, vi } from "vitest";
import {
	factoryRevision,
	published,
	reviewed,
	usage,
} from "../../../tests/support/factory-world.js";

// Each test starts many Git processes, which take longer on a busy machine.
vi.setConfig({ testTimeout: 30_000 });

it("records everything that an agent worked with before it starts", async () => {
	const world = await published([reviewed(), reviewed()], {
		autonomyLevel: 3,
		execution: { model: "claude-model" },
	});
	await world.settle();
	const { entries } = world.github.recorded("audit/7.json");
	const text = JSON.stringify(entries);
	// The words themselves stay where they are.
	expect(text).not.toContain("is too low");
	expect(text).not.toContain("Use tabs in this project");
	const started = entries.filter(
		({ type }: { type: string }) => type === "run-started",
	);
	expect(started).toHaveLength(3);
	expect(started[0]).toMatchObject({
		task: "implement",
		initiator: "owner",
		permissions: expect.arrayContaining(["edit-files"]),
		provider: "claude-code",
		model: "claude-model",
		revision: world.base,
		projectRevision: world.base,
		factoryRevision,
		sources: expect.arrayContaining([
			expect.objectContaining({ kind: "skill", digest: expect.any(String) }),
			expect.objectContaining({ kind: "guidance", name: "AGENTS.md" }),
		]),
	});
	expect(started[1]).toMatchObject({ task: "review", revision: world.head() });
	expect(started[1].permissions).not.toContain("edit-files");
	for (const { runId } of started)
		expect(entries).toContainEqual(
			expect.objectContaining({ type: "run-ended", runId, usage }),
		);
});

it("pauses merges after a broken one until somebody closes the notice", async () => {
	const world = await published([reviewed(), reviewed()]);
	const { github, tell } = world;
	await world.settle();
	expect(world.checks("merge-eligibility").at(-1)?.conclusion).toBe("success");
	// The merge of another ticket turned out to be broken.
	const at = new Date().toISOString();
	const operations = {
		version: 1,
		incidents: [],
		pauses: [
			{
				id: "p1",
				breaker: "failedVerifications",
				operations: ["merge"],
				at,
				incidents: [
					{
						breaker: "failedVerifications",
						at,
						ticket: 7,
						detail: "ci failed",
					},
				],
			},
		],
	};
	github.record("operations.json", operations);
	await tell("schedule");
	expect(world.checks("merge-eligibility").at(-1)).toMatchObject({
		conclusion: "action_required",
		output: { title: "Merges are paused" },
	});
	const notice = [...github.issues.values()].find(({ title }) =>
		title.startsWith("The factory paused merges"),
	);
	const number = notice?.number ?? 0;
	expect(notice?.body).toContain("ci failed");
	github.close(number, "owner");
	await tell("issues", { action: "closed", issue: github.issues.get(number) });
	expect(world.checks("merge-eligibility").at(-1)?.conclusion).toBe("success");
	expect(github.recorded("operations.json").pauses).toMatchObject([
		{ resumed: { by: "owner" } },
	]);
	// It never became a ticket.
	expect(world.records(number)).toBeNull();
});
