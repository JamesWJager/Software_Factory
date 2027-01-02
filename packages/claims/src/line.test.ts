import { expect, it } from "vitest";
import { nextToMerge, type Order, type Turn } from "./line.js";

const onto = "b".repeat(40);
const now = new Date("2027-01-02T12:00:00Z");
const minutesAgo = (minutes: number) =>
	new Date(now.getTime() - minutes * 60_000).toISOString();
/** A change that is ready. The lower its number, the longer. */
const ready = (ticket: number, more: Partial<Turn> = {}): Turn => ({
	ticket,
	pullRequest: ticket + 100,
	since: minutesAgo(1000 - ticket),
	state: "ready-to-merge",
	head: "a".repeat(40),
	isRepair: false,
	isMerged: false,
	isOver: false,
	waitsForChecks: false,
	hasConflict: false,
	...more,
});
const refused = (minutes: number, head = "a".repeat(40)) => ({
	refused: { head, onto, at: minutesAgo(minutes), why: "No" },
});
const next = (
	turns: Turn[],
	more: Partial<Parameters<typeof nextToMerge>[1]> = {},
) => {
	const order: Order = {
		...{ turns, unverified: [], problems: [], merging: undefined },
		isPaused: false,
	};
	return nextToMerge(order, { onto, now, ...more })?.ticket;
};

it("does not let several that were refused long ago use up every start", () => {
	const old = [1, 2, 3, 4, 5].map((ticket) => ready(ticket, refused(60)));
	expect(next([...old, ready(6)])).toBe(6);
	// Nothing else is left, so they get another chance.
	expect(next(old)).toBe(1);
});

it("asks again for a refused one only after a while, or when something changed", () => {
	const turn = ready(1, refused(10));
	expect(next([turn])).toBeUndefined();
	expect(next([turn], { retries: 1 })).toBe(1);
	expect(next([turn], { onto: "c".repeat(40) })).toBe(1);
	expect(next([ready(1, refused(10, "d".repeat(40)))])).toBe(1);
});

it("passes over those that have to be brought up to date first", () => {
	expect(next([ready(1), ready(2)], { behind: [1] })).toBe(2);
	expect(next([ready(1)], { behind: [1] })).toBeUndefined();
});
