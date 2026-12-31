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
	isInterrupted: false,
	isBegun: false,
	...more,
});
const earlier = [
	{ at: "2026-12-31T00:00:00.000Z", head: "0".repeat(40), onto: latest },
];

/** Which tickets get an update, with these changes in line. */
async function updated(
	tickets: InLine[],
	{
		current = [] as number[],
		broken = [] as number[],
		gone = [] as number[],
		faulty = [] as number[],
		problems = [] as { ticket: number; message: string }[],
	} = {},
) {
	const merged: number[] = [];
	const comments: number[] = [];
	const factory = {
		changesInLine: async () => ({ line: tickets, problems }),
		beginUpdate: async () => true,
		refuseUpdate: async () => {},
		sync: async (ticket: number) => {
			if (gone.includes(ticket))
				throw Object.assign(Error("Gone"), { kind: "not-found" });
			if (faulty.includes(ticket)) throw Error("Bad gateway");
		},
		read: async (ticket: number) => ({
			record: tickets.find((other) => other.ticket === ticket),
		}),
	} as unknown as Factory;
	const { updateNext } = updateSteps({
		config: parseProjectConfig("{pullRequests: {requireUpToDate: true}}"),
		factory,
		pulls: {
			missing: async (head) => {
				if (broken.includes(Number(head[0]))) throw Error("Not found");
				return current.includes(Number(head[0])) ? undefined : latest;
			},
			difference: async () => ({ paths: [] }),
			bringUpToDate: async ({ ticket }) => {
				merged.push(ticket);
				return "updated";
			},
			commentOnce: async (pullRequest) => {
				comments.push(pullRequest);
			},
		},
	});
	const note = await updateNext("run");
	return { merged, comments, note };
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
	[
		"is reviewed again",
		change(2, "in-review", { updates: earlier, isBegun: true }),
		[],
	],
	[
		"is corrected",
		change(2, "needs-rework", { updates: earlier, isBegun: true }),
		[],
	],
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

it("finishes an update that was interrupted before it begins another", async () => {
	const { merged } = await updated([
		change(1, "ready-to-merge"),
		change(2, "needs-approval", { isBegun: true, isInterrupted: true }),
	]);
	expect(merged).toEqual([2]);
});

it("does not count what GitHub refused", async () => {
	const refused = { ...earlier[0], onto: latest, refused: true } as const;
	const updates = Array(5).fill(refused) as InLine["updates"];
	const { merged } = await updated([change(1, "ready-to-merge", { updates })]);
	expect(merged).toEqual([1]);
});

it("leaves out a change that cannot be compared, and says so", async () => {
	const { merged, note } = await updated(
		[change(1, "ready-to-merge"), change(2, "ready-to-merge")],
		{ broken: [1] },
	);
	expect(merged).toEqual([2]);
	expect(note).toContain("#1 is left out: Not found");
});

it("goes on when a ticket cannot be read or is gone", async () => {
	const { merged, note } = await updated(
		[change(1, "ready-to-merge"), change(2, "ready-to-merge")],
		{ gone: [1], problems: [{ ticket: 3, message: "Invalid" }] },
	);
	expect(merged).toEqual([2]);
	expect(note).toContain("#1 is left out: Gone");
	expect(note).toContain("#3 is left out: Invalid");
});

it("says again that a person has to act, in case nobody saw it", async () => {
	const head = "1".repeat(40);
	const updates = [
		{ ...earlier[0], head, onto: latest, refused: true },
	] as InLine["updates"];
	const { merged, comments } = await updated([
		change(1, "ready-to-merge", { updates }),
	]);
	expect(merged).toEqual([]);
	expect(comments).toEqual([101]);
});

it("does not wait for a change whose issue is gone", async () => {
	const waiting = [
		change(1, "in-review", { isBegun: true, updates: earlier }),
		change(2, "verifying"),
		change(4, "ready-to-merge"),
		change(3, "ready-to-merge"),
	];
	const { merged, note } = await updated(waiting, {
		gone: [1, 2, 4],
		current: [4],
	});
	expect(merged).toEqual([3]);
	expect(note).toContain("#1 is left out: Its issue is gone");
	// Another fault can pass, so the others go on waiting.
	expect(await updated(waiting, { faulty: [1] })).toMatchObject({
		merged: [],
	});
});
