import { expect, it } from "vitest";
import type { InLine } from "../../claims/src/index.js";
import { parseProjectConfig } from "../../config/src/index.js";
import { updateSteps } from "./updating.js";

type Factory = Parameters<typeof updateSteps>[0]["factory"];
const latest = "f".repeat(40);
const change = (
	ticket: number,
	state: InLine["state"],
	more: Partial<InLine> = {},
): InLine => ({
	ticket,
	state,
	head: `${ticket}`.repeat(40),
	pullRequest: ticket + 100,
	updates: [],
	isRepair: false,
	...more,
});
const earlier = [
	{ at: "2026-12-31T00:00:00.000Z", head: "0".repeat(40), onto: latest },
];

/** Which tickets get an update, with these changes in line. */
async function updated(
	tickets: InLine[],
	{ current = [] as number[], isPaused = false } = {},
) {
	const merged: number[] = [];
	const comments: number[] = [];
	const factory = {
		changesInLine: async () => ({ isPaused, tickets }),
		beginUpdate: async () => true,
		sync: async () => {},
		read: async (ticket: number) => ({
			record: tickets.find((other) => other.ticket === ticket),
		}),
	} as unknown as Factory;
	const { updateNext } = updateSteps({
		config: parseProjectConfig("{pullRequests: {requireUpToDate: true}}"),
		factory,
		pulls: {
			missing: async (head) =>
				current.includes(Number(head[0])) ? undefined : latest,
			bringUpToDate: async ({ ticket }) => {
				merged.push(ticket);
				return "updated";
			},
			commentOnce: async (pullRequest) => {
				comments.push(pullRequest);
			},
		},
	});
	await updateNext();
	return { merged, comments };
}

it("updates only one of several finished changes", async () => {
	const { merged } = await updated([
		change(1, "needs-approval"),
		change(2, "ready-to-merge"),
		change(3, "ready-to-merge"),
	]);
	expect(merged).toEqual([2]);
});

it.each([
	["is up to date", change(2, "ready-to-merge"), [2]],
	["is reviewed again", change(2, "in-review", { updates: earlier }), []],
	["is corrected", change(2, "needs-rework", { updates: earlier }), []],
	["was merged and is not verified", change(2, "verifying"), []],
])("lets the others wait while one %s", async (_, first, current) => {
	const { merged } = await updated([change(1, "ready-to-merge"), first], {
		current,
	});
	expect(merged).toEqual([]);
});

it.each([
	["waits for a person", change(2, "ready-for-human", { updates: earlier })],
	["is reviewed for the first time", change(2, "in-review")],
	[
		"has had every update it can get",
		change(2, "ready-to-merge", {
			updates: [...earlier, ...earlier, ...earlier],
		}),
	],
])("goes on with the next one when another %s", async (_, other) => {
	const { merged } = await updated([other, change(3, "ready-to-merge")]);
	expect(merged).toEqual([3]);
});

it("goes on with the approvals when no finished change can be updated", async () => {
	const head = "2".repeat(40);
	const refused = [{ ...earlier[0], head, onto: latest, refused: true }];
	const { merged } = await updated([
		change(2, "ready-to-merge", { updates: refused as InLine["updates"] }),
		change(1, "needs-approval"),
	]);
	expect(merged).toEqual([1]);
});

it("updates only the repair while merges are paused", async () => {
	const { merged } = await updated(
		[
			change(1, "ready-to-merge"),
			change(2, "ready-to-merge", { isRepair: true }),
		],
		{ isPaused: true },
	);
	expect(merged).toEqual([2]);
});
