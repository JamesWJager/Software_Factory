import { z } from "zod";
import type { TicketRecord, TicketState } from "../../lifecycle/src/index.js";

const number = z.number().int().positive();
const commit = z.string().regex(/^[a-f0-9]{40}$/);
/** What is remembered about the turn of one pull request. */
const placeSchema = z.strictObject({
	ticket: number,
	pullRequest: number,
	/** When it was first ready to merge. Nothing that happens later changes it. */
	since: z.iso.datetime().optional(),
	/** Names the words that people last read about it. */
	shown: z.string().optional(),
	/** Why this commit could not be merged into that one, when somebody tried. */
	refused: z
		.strictObject({
			head: commit,
			onto: commit,
			at: z.iso.datetime(),
			why: z.string(),
		})
		.optional(),
	/** The factory merged it while it lacked commits of the default branch. */
	mergedBehind: z.literal(true).optional(),
});
export type Place = z.infer<typeof placeSchema>;
/** The one merge that is under way, from its plan until its result is known. */
const mergingSchema = z.strictObject({
	/** Names this attempt. */
	id: z.string().min(1),
	ticket: number,
	pullRequest: number,
	head: commit,
	/** The latest commit of the target branch when the merge was planned. */
	onto: commit,
	/** It lacks that commit, which the project allows. */
	isBehind: z.literal(true).optional(),
	at: z.iso.datetime(),
	/** Nothing shows what became of it, so a person has to look. */
	isStuck: z.literal(true).optional(),
});
export type Merging = z.infer<typeof mergingSchema>;
export const lineSchema = z.strictObject({
	version: z.literal(1),
	places: z.array(placeSchema),
	merging: mergingSchema.optional(),
});
export type Line = z.infer<typeof lineSchema>;
export const emptyLine: Line = { version: 1, places: [] };

/** States in which people want to know what a merge still waits for. */
const noted: TicketState[] = ["needs-approval", "ready-to-merge", "verifying"];

/**
 * Notes a pull request as soon as it is finished, and the moment when it was
 * first ready to merge. A later commit, check or review leaves that moment as it
 * is, so nothing that keeps happening can push a change back.
 */
export function withPlaceOf(
	places: Place[],
	{ ticket, pullRequest, state }: TicketRecord,
	now: Date,
): Place[] {
	if (pullRequest === undefined) return places;
	const isItsOwn = (place: Place) => place.ticket === ticket;
	// Whoever decides anew decides about another attempt to merge it too.
	if (state !== "ready-to-merge" && places.find(isItsOwn)?.refused)
		places = places.map(({ refused, ...place }) =>
			isItsOwn(place) || !refused ? place : { ...place, refused },
		);
	if (!noted.includes(state)) return places;
	// A fix after a merge has another pull request, which starts anew.
	const known = places.find(
		(place) => isItsOwn(place) && place.pullRequest === pullRequest,
	);
	const isFirstTime = state === "ready-to-merge" && !known?.since;
	if (known && !isFirstTime) return places;
	return [
		...places.filter((place) => !isItsOwn(place)),
		{
			...(known ?? { ticket, pullRequest }),
			...(isFirstTime && { since: now.toISOString() }),
		},
	];
}

/** What decides about the turn of a pull request in the order of merges. */
export type Turn = Place & {
	state: TicketState;
	head: string | undefined;
	/** It repairs the default branch, so a pause does not hold it. */
	isRepair: boolean;
	isMerged: boolean;
	/** Nothing about it changes any more, so this is the last look at it. */
	isOver: boolean;
	waitsForChecks: boolean;
	/** An agent has to settle a conflict with the default branch. */
	hasConflict: boolean;
};
/** A merge of which nobody knows yet whether it works. */
export type UnverifiedMerge = {
	ticket: number;
	pullRequest: number | undefined;
	/** Its checks can still end. Otherwise a person has to look. */
	isRunning: boolean;
};
export type Order = {
	turns: Turn[];
	unverified: UnverifiedMerge[];
	/** Tickets whose records nobody can read. */
	problems: { ticket: number; message: string }[];
	isPaused: boolean;
	merging: Merging | undefined;
};
export type Eligible = Turn & { since: string; head: string };
export const isEligible = (turn: Turn): turn is Eligible =>
	turn.state === "ready-to-merge" &&
	turn.since !== undefined &&
	turn.head !== undefined &&
	!turn.isMerged &&
	!turn.isOver;

/**
 * A repair goes before the rest. Then whichever was ready first, and of two from
 * the same moment, the lower number. One that never was ready comes last.
 */
export const byTurn = (
	a: Pick<Turn, "isRepair" | "since" | "pullRequest">,
	b: Pick<Turn, "isRepair" | "since" | "pullRequest">,
) =>
	Number(b.isRepair) - Number(a.isRepair) ||
	Number(!a.since) - Number(!b.since) ||
	(a.since && b.since ? Date.parse(a.since) - Date.parse(b.since) : 0) ||
	a.pullRequest - b.pullRequest;

/**
 * All that can be merged, the next one first. While merges are paused, only repairs have a turn.
 */
export const inOrder = ({ turns, isPaused }: Order): Eligible[] =>
	turns
		.filter(isEligible)
		.filter(({ isRepair }) => isRepair || !isPaused)
		.sort(byTurn);

/** Earlier merges that this one has to wait for. */
export const waitsFor = (
	{ unverified }: Order,
	{ isRepair }: Pick<Turn, "isRepair">,
) =>
	// A repair may be what it takes to get a result.
	unverified.filter(({ isRunning }) => isRunning || !isRepair);

/**
 * After this long, the Git host is asked again for a merge that it refused. It
 * is a little less than the hour between two starts that nothing else causes.
 */
const refusalLasts = 50 * 60_000;

/**
 * The pull request whose turn it is, if one may be merged at all as far as the
 * factory's records go. One that the Git host refused lets the others go ahead
 * until something about it changes. It is asked for again after a while, but only
 * when no other is left, so that several of them cannot keep the rest waiting.
 */
export function nextToMerge(
	order: Order,
	{
		onto,
		now,
		retries,
		behind = [],
	}: {
		onto: string;
		now: Date;
		/** A ticket for which an earlier refusal does not count any more. */
		retries?: number | undefined;
		/** Tickets whose changes have to be brought up to date first. */
		behind?: number[];
	},
): Eligible | undefined {
	if (order.merging || order.problems.length) return undefined;
	/** When the last attempt to merge exactly this was refused. */
	const refusedAt = ({ ticket, refused, head }: Turn) =>
		ticket !== retries && refused?.head === head && refused?.onto === onto
			? refused.at
			: undefined;
	const line = inOrder(order).filter(
		(turn) => !waitsFor(order, turn).length && !behind.includes(turn.ticket),
	);
	return (
		line.find((turn) => refusedAt(turn) === undefined) ??
		line.find(
			(turn) =>
				now.getTime() - Date.parse(refusedAt(turn) ?? "") >= refusalLasts,
		)
	);
}
