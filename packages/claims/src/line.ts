import { z } from "zod";
import type { TicketRecord, TicketState } from "../../lifecycle/src/index.js";

const number = z.number().int().positive();
/** What is remembered about the turn of one pull request. */
const placeSchema = z.strictObject({
	ticket: number,
	pullRequest: number,
	/** When it was first ready to merge. Nothing that happens later changes it. */
	since: z.iso.datetime().optional(),
	/** Names the words that people last read about it. */
	shown: z.string().optional(),
});
export type Place = z.infer<typeof placeSchema>;
export const lineSchema = z.strictObject({
	version: z.literal(1),
	places: z.array(placeSchema),
});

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
	if (pullRequest === undefined || !noted.includes(state)) return places;
	const isItsOwn = (place: Place) => place.ticket === ticket;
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

/** The earliest first. Of two from the same moment, the lower number. */
export const byPlace = (
	a: { since: string; pullRequest: number },
	b: { since: string; pullRequest: number },
) => Date.parse(a.since) - Date.parse(b.since) || a.pullRequest - b.pullRequest;
