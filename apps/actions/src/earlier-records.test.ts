import { readFileSync } from "node:fs";
import { expect, it, vi } from "vitest";
import {
	reviewed,
	setup,
	ticket,
	works,
} from "../../../tests/support/factory-world.js";

// It starts many Git processes, which take longer on a busy machine.
vi.setConfig({ testTimeout: 60_000 });

/**
 * What v0.1.0 (commit 41efa88) left behind when it ran its certification
 * rehearsal: a ticket that went all the way, one that used up its budget, and
 * the ledger, the pauses and the audit records of both.
 */
const earlier: Record<string, object> = JSON.parse(
	readFileSync("tests/fixtures/v0.1.0/records.json", "utf8"),
);

it("goes on from the records of a v0.1.0 project as they are", async () => {
	const world = setup([works, reviewed(), reviewed()], {
		autonomyLevel: 3,
		// The ticket had used up the five dollars it had.
		budgets: { maxCostPerTicket: 20 },
	});
	const { github, tell, records, labels } = world;
	for (const [path, content] of Object.entries(earlier))
		github.record(path, content);
	github.addIssue(7, { ...ticket, labels: [{ name: "completed" }] });
	github.close(7, "owner");
	github.addIssue(8, { ...ticket, labels: [{ name: "ready-for-human" }] });

	// Starting it changes nothing about what is there.
	await tell("schedule");
	await world.settle();
	expect(world.given).toEqual([]);
	for (const [path, content] of Object.entries(earlier))
		expect(github.recorded(path)).toEqual(content);

	await world.run(world.authorize(8));
	await world.settle("in-review");
	await world.settle();
	expect(world.given.map((run) => run.split(" ")[1])).toEqual([
		"implement",
		"review",
		"review",
	]);
	expect(records(8)).toMatchObject({ pending: [] });
	expect(labels(8)).toEqual(["ready-to-merge"]);
	// It adds to the history of the earlier version.
	const before = (earlier["audit/8.json"] as { entries: object[] }).entries;
	expect(
		github.recorded("audit/8.json").entries.slice(0, before.length),
	).toEqual(before);
	expect(records(7)).toEqual(earlier["tickets/7.json"]);
});
