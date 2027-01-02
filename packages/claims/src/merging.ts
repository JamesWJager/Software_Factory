import { pauseOf } from "../../breakers/src/index.js";
import type { TicketEvent, Transition } from "../../lifecycle/src/index.js";
import { type HeldBack, unlessHeldBack } from "../../switches/src/index.js";
import { auditText, type MergeOutcome, switchBehind } from "./audit.js";
import { adjudicationsAbout, countingReviews } from "./disputes.js";
import {
	type Adjudication,
	change,
	conflictOf,
	known,
	load,
	loadLine,
	loadOperations,
	logged,
	type Save,
	type TicketDocument,
	ticketsIn,
} from "./documents.js";
import {
	type Line,
	type Merging,
	nextToMerge,
	type Order,
	type Place,
	type Turn,
	type UnverifiedMerge,
} from "./line.js";
import {
	type Gate,
	type MergeResult,
	mergeMethod,
	type Snapshot,
	type StateStore,
	type TicketTracker,
} from "./ports.js";

/** What became of a planned merge, as far as the factory found out. */
export type MergeEnd =
	| Extract<MergeResult, { kind: "merged" | "not-merged" | "unknown" }>
	/** The Git host said no, or it is not the factory's to merge. */
	| { kind: "refused"; why: string }
	/** The factory did not ask after all. */
	| { kind: "withdrawn"; why: string; heldBy?: HeldBack["found"] }
	/** Somebody looked at what the factory could not settle. */
	| { kind: "settled-by-person" };

const messageOf = (error: unknown) =>
	error instanceof Error ? error.message : String(error);

/**
 * Keeps the order of merges and the one merge that is under way. A merge is
 * saved before the Git host is asked for it, and nothing else is merged until
 * the records say what became of it. So it does not matter which process asks,
 * or whether it lives long enough to hear the answer.
 */
export function mergeKeeper(options: {
	/** Asks before it saves whether the factory may work. */
	store: StateStore;
	tracker: Pick<
		TicketTracker,
		"read" | "open" | "close" | "closing" | "reopen" | "commentOnce"
	>;
	wait: (milliseconds: number) => Promise<void>;
	now: () => Date;
	policy: string | undefined;
	/** Whether the autonomy level covers merges. */
	isCovered: boolean;
	/** Whether the owner also lets the factory merge. */
	mergesItself: boolean;
	/** What uninvolved agents decided about disputes, as far as it counts. */
	decisionsIn(document: TicketDocument): Adjudication[];
	update: Save;
	/** Saves without asking whether the factory may work. */
	saveAnyway: Save;
	advance(
		document: TicketDocument,
		event: TicketEvent,
	): { result: Transition; document: TicketDocument };
	compare(document: TicketDocument): Promise<{
		missed?: TicketEvent | undefined;
		gate?: Awaited<ReturnType<Gate["read"]>> | undefined;
	}>;
}) {
	const { store, tracker, wait, now, isCovered, mergesItself, advance } =
		options;

	/**
	 * The turn of every pull request that is finished, and every merge that
	 * nobody has verified yet. Nothing where merges are left to people, unless
	 * something is left from before.
	 */
	const order = async () => {
		const snapshot = await store.snapshot();
		const { places, merging } = await loadLine(snapshot);
		return places.length || merging || isCovered
			? orderIn(snapshot)
			: undefined;
	};
	async function orderIn(snapshot: Snapshot): Promise<Order> {
		const { places, merging } = await loadLine(snapshot);
		const open = await tracker.open();
		const turns: Turn[] = [];
		const unverified: UnverifiedMerge[] = [];
		const problems: Order["problems"] = [];
		const tickets = new Set([
			...places.map(({ ticket }) => ticket),
			...(isCovered
				? ticketsIn(snapshot).filter((ticket) => open.includes(ticket))
				: []),
		]);
		for (const ticket of tickets)
			try {
				const document = known(await load(snapshot, ticket), ticket);
				const { record, waiting } = document;
				const { state, head, mergeCommit, pullRequest } = record;
				const isClosed = !open.includes(ticket) && !(await isOpen(ticket));
				const isAwaited =
					mergesItself &&
					hasOpenMerge(document, merging) &&
					!isReleased(document, merging);
				const isOver = isClosed && !isAwaited;
				// What a failure stops is up to the pause that it can lead to.
				if (
					mergeCommit &&
					state !== "completed" &&
					!isOver &&
					!hasResult(document)
				)
					unverified.push({
						ticket,
						pullRequest,
						isRunning: state === "verifying",
					});
				const place = places.find((found) => found.ticket === ticket);
				if (!place) continue;
				// A fix after a merge has a pull request of its own.
				const isCurrent = place.pullRequest === pullRequest;
				turns.push({
					...place,
					state,
					head,
					isRepair: await isRepairing(snapshot, document),
					isMerged: !isCurrent || mergeCommit !== undefined,
					isOver: isOver || !isCurrent,
					waitsForChecks: waiting !== undefined && waiting.head === head,
					hasConflict: conflictOf(document.updates, head) !== undefined,
				});
			} catch (error) {
				unlessHeldBack(error);
				problems.push({ ticket, message: messageOf(error) });
			}
		const operations = await loadOperations(snapshot);
		const isPaused = pauseOf(operations, "merge") !== undefined;
		return { turns, unverified, problems, isPaused, merging };
	}
	/** An issue can lack its label for a moment, or be gone for good. */
	const isOpen = (ticket: number) =>
		tracker.read(ticket).then(
			({ open }) => open,
			(error) => {
				if ((error as { kind?: unknown }).kind === "not-found") return false;
				throw error;
			},
		);

	/** Whether nobody knows yet that the merge for a ticket works. */
	const hasOpenMerge = (
		{ record: { ticket, state, mergeCommit } }: TicketDocument,
		merging: Merging | undefined,
	) =>
		merging?.ticket === ticket ||
		(mergeCommit !== undefined && state !== "completed");
	const hasResult = ({ record, verifications }: TicketDocument) =>
		verifications?.some(
			({ mergeCommit }) => mergeCommit === record.mergeCommit,
		) ?? false;

	/**
	 * What a person has to vouch for to end the wait for it: the merge that is
	 * under way, or the commit that came of it.
	 */
	const openMergeOf = (
		document: TicketDocument,
		merging: Merging | undefined,
	) => {
		if (!hasOpenMerge(document, merging)) return undefined;
		const { ticket, mergeCommit } = document.record;
		return merging?.ticket === ticket ? merging.id : mergeCommit;
	};
	/** Whether somebody who may decide for the project vouched for the merge. */
	const isReleased = (
		document: TicketDocument,
		merging: Merging | undefined,
	) => {
		const { released } = document;
		return (
			released !== undefined &&
			!released.isTooEarly &&
			released.about === openMergeOf(document, merging)
		);
	};

	/**
	 * Notes whoever ended the wait for a merge by closing its ticket. Its author
	 * can close it too, and so can words in a commit. Where the factory merges,
	 * that decides nothing, so then it opens the ticket again. Whether somebody
	 * had the say is judged once, because people can lose their access later.
	 */
	async function noteClosing(ticket: number) {
		if (!mergesItself) return;
		const snapshot = await store.snapshot();
		const { document } = await load(snapshot, ticket);
		const { places, merging } = await loadLine(snapshot);
		const about = document && openMergeOf(document, merging);
		// Merges from before the project had an order are not its business.
		const isInLine =
			merging?.ticket === ticket ||
			places.some((place) => place.ticket === ticket);
		if (!document || about === undefined || !isInLine) return;
		const { released } = document;
		const closing = await tracker.closing(ticket);
		const id = closing === "missing" ? closing : closing?.id;
		const by = closing === "missing" ? undefined : closing?.by;
		const isKnown = released?.about === about && released.closing === id;
		if (isKnown && !released.isTooEarly) return;
		const save = (next: TicketDocument["released"]) =>
			options.update(ticket, (state) => {
				const { released: _, ...rest } = known(state, ticket);
				return {
					result: undefined,
					message: `Note who closed #${ticket}`,
					document: { ...rest, ...(next && { released: next }) },
				};
			});
		if (id === undefined) return released && save(undefined);
		if (!isKnown && (closing === "missing" || by !== undefined))
			return save({ about, closing: id, ...(by !== undefined && { by }) });
		await tracker.reopen(ticket);
		await tracker.commentOnce(
			ticket,
			`reopened-${id}`,
			"The factory opened this ticket again, because nothing shows yet that its merged work is fine. It closes the ticket itself once the checks on the default branch pass. Somebody with write access can also look at the work and close it by hand.",
		);
		// Another job may have finished the ticket at that very moment.
		const { document: now } = await load(await store.snapshot(), ticket);
		if (now?.record.state === "completed") await tracker.close(ticket);
	}

	/** Whether a person settled what the factory asked them on a ticket. */
	async function hasPersonDecided(ticket: number) {
		const snapshot = await store.snapshot();
		const { document } = await load(snapshot, ticket);
		if (document?.record.state !== "ready-for-human") return true;
		const { merging } = await loadLine(snapshot);
		return mergesItself
			? isReleased(document, merging)
			: !(await isOpen(ticket));
	}

	/**
	 * Whether a change still repairs the default branch. Once the merges that it
	 * was opened for turned out fine some other way, it is a change like any other.
	 */
	async function isRepairing(
		snapshot: Snapshot,
		{ isRepair, repairs = [] }: TicketDocument,
	): Promise<boolean> {
		if (!isRepair || !repairs.length) return isRepair ?? false;
		for (const ticket of repairs) {
			const { document } = await load(snapshot, ticket);
			const isDone =
				document?.record.state === "completed" ||
				(document !== undefined && isReleased(document, undefined));
			if (!isDone) return true;
		}
		return false;
	}

	/**
	 * Remembers what people read about the turn of a pull request. Answers false
	 * when another job said something meanwhile, so that it has to be said again.
	 */
	const noteShown = (
		{ ticket, pullRequest, shown: before, isOver }: Turn,
		shown: string,
	) =>
		change(store, wait, ticket, async (_, base) => {
			const line = await loadLine(base);
			const { places } = line;
			const isIt = (place: Place) =>
				place.ticket === ticket && place.pullRequest === pullRequest;
			const message = `Show the turn of pull request ${pullRequest}`;
			const current = places.find(isIt);
			if (current && current.shown !== before)
				return { message, result: false };
			if (!current || (current.shown === shown && !isOver))
				return { message, result: true };
			return {
				message,
				result: true,
				line: {
					...line,
					places: isOver
						? places.filter((place) => !isIt(place))
						: places.map((place) =>
								isIt(place) ? { ...place, shown } : place,
							),
				},
			};
		});

	/**
	 * Takes the turn for one merge, with the reasons why the change qualified.
	 * Nothing when the turn is not free, or belongs to another one by now.
	 */
	const plan = ({
		target,
		retries,
		behind,
		isBehind,
		...wanted
	}: Pick<Merging, "id" | "ticket" | "pullRequest" | "head" | "onto"> & {
		/** The name of the branch that it goes into. */
		target: string;
		/** A ticket for which an earlier refusal does not count any more. */
		retries?: number | undefined;
		/** Tickets whose changes have to be brought up to date first. */
		behind?: number[];
		/** Whether this one lacks the latest commit of the target. */
		isBehind: boolean;
	}): Promise<Merging | undefined> =>
		options.update(wanted.ticket, async (state, base) => {
			const message = `Plan the merge of pull request ${wanted.pullRequest}`;
			const next = nextToMerge(await orderIn(base), {
				...{ onto: wanted.onto, now: now(), retries, behind },
			});
			if (next?.ticket !== wanted.ticket || next.head !== wanted.head)
				return { message, result: undefined };
			const current = known(state, wanted.ticket);
			const { record, authorized } = current;
			const reviews = countingReviews({
				head: wanted.head,
				content: authorized?.content,
				reviews: current.reviews,
			}).filter(({ result }) => result);
			const settledBy = adjudicationsAbout(
				reviews,
				options.decisionsIn(current),
			);
			const runOf = ({ agent, runId }: { agent: string; runId: string }) => ({
				agent,
				runId,
			});
			const { isRepair } = next;
			const { policy } = options;
			const at = now().toISOString();
			const risk = isBehind && { isBehind: true as const };
			const merging = { ...wanted, ...risk, at };
			return {
				message,
				result: merging,
				line: { ...(await loadLine(base)), merging },
				document: logged(current, {
					type: "merge-planned",
					at,
					id: wanted.id,
					pullRequest: wanted.pullRequest,
					revision: wanted.head,
					target,
					targetRevision: wanted.onto,
					method: mergeMethod,
					...(record.authorizedBy && { initiator: record.authorizedBy }),
					...(record.approvedBy && { approvedBy: record.approvedBy }),
					...(authorized && { contentDigest: authorized.content }),
					...(policy && { policy }),
					reviews: reviews.map(runOf),
					...(settledBy.length && { adjudications: settledBy.map(runOf) }),
					...(isRepair && { isRepair: true }),
					...risk,
				}),
			};
		});

	/**
	 * Compares a planned merge once more with everything it rests on. Answers
	 * with the checks that passed, or with the reason why it is off.
	 */
	async function isStillReady({ id, ticket, head }: Merging): Promise<
		| { passed: string[] }
		| {
				problem: string;
				/** Looking again does not help, so the others go ahead. */
				isLasting?: true;
		  }
	> {
		const snapshot = await store.snapshot();
		const { merging } = await loadLine(snapshot);
		if (merging?.id !== id)
			return { problem: "another job settled this merge meanwhile" };
		const state = await load(snapshot, ticket);
		const document = known(state, ticket);
		const { record, authorized } = document;
		if (
			pauseOf(state.operations, "merge") &&
			!(await isRepairing(snapshot, document))
		)
			return { problem: "merges were paused meanwhile" };
		const problem = "something about the pull request or its ticket changed";
		if (record.state !== "ready-to-merge" || record.head !== head)
			return { problem };
		const { missed, gate } = await options.compare(document);
		if (missed || !gate) return { problem };
		// A check can lose its result, and then a person has to vouch for it.
		if (!gate.isProven && !gate.approvedBy)
			return {
				problem:
					"its checks do not show any more that it works, and nobody approved it. Run them again, or approve the commit in a review on GitHub and write a comment on the pull request",
				isLasting: true,
			};
		const { contentDigest } = await tracker.read(ticket);
		if (contentDigest !== authorized?.content)
			return {
				problem:
					"somebody changed the words of its ticket after the work was approved. Put the old words back, or add `ready-for-agent` to the ticket again. Then the factory reviews the change against the new words",
				isLasting: true,
			};
		return { passed: gate.passed };
	}

	/**
	 * Writes down what became of a merge. The turn is free again after that,
	 * unless nobody knows: then a person gets the ticket, and the turn stays taken
	 * until that is settled.
	 */
	async function settle(
		merging: Merging,
		end: MergeEnd,
		{ passed }: { passed?: string[] | undefined } = {},
	) {
		const { id, ticket, pullRequest } = merging;
		await options.saveAnyway(ticket, async (state, base) => {
			const message = `Settle the merge of pull request ${pullRequest}`;
			const line = await loadLine(base);
			const isTaken = line.merging?.id === id;
			const current = known(state, ticket);
			const outcome = { message, result: undefined };
			if (end.kind === "merged") {
				const document = withMerge(current, merging, end);
				if (!isTaken && document === current) return outcome;
				return {
					...outcome,
					line: freed(line, id, {
						// Somebody can have merged a newer commit meanwhile.
						...(merging.isBehind &&
							end.head === merging.head && { mergedBehind: true }),
					}),
					document: ended(document, merging, end, passed),
				};
			}
			if (!isTaken) return outcome;
			if (end.kind === "unknown") {
				if (line.merging?.isStuck) return outcome;
				const reason = `The factory asked GitHub to merge pull request ${pullRequest}, and nothing shows for sure whether that happened: ${auditText(end.why)}. Nothing else is merged meanwhile. Look at the pull request and at the default branch. Close this ticket if its work is there. If it is not, add \`ready-for-agent\` yourself, and the factory goes on with it`;
				return {
					...outcome,
					line: { ...line, merging: { ...merging, isStuck: true } },
					document: ended(
						handedOver(current, id, reason),
						merging,
						end,
						passed,
					),
				};
			}
			return {
				...outcome,
				line: freed(line, id, {
					...(end.kind === "refused" && {
						refused: refusalOf(merging, end.why),
					}),
				}),
				document: ended(current, merging, end, passed),
			};
		});
	}

	/** Gives the ticket to a person, who reads why even if they had it before. */
	function handedOver(document: TicketDocument, id: string, reason: string) {
		const next = advance(document, {
			id: `merge:${id}:unknown`,
			type: "escalated",
			reason,
		});
		if (next.result.kind === "applied") return next.document;
		const operation = {
			type: "notify-owner" as const,
			reason: "escalated" as const,
			detail: reason,
		};
		const at = now().toISOString();
		const { released } = document;
		return {
			...document,
			// Whoever closed it before could not know what to look for.
			...(released?.about === id && {
				released: { ...released, isTooEarly: true as const },
			}),
			pending: [
				...document.pending,
				{ id: `merge-${id}-unknown`, operation, at },
			],
		};
	}

	/** The ticket after its merge, unless the factory noticed that before. */
	function withMerge(
		document: TicketDocument,
		{ id, pullRequest }: Merging,
		{ head, mergeCommit, mergedBy }: Extract<MergeEnd, { kind: "merged" }>,
	) {
		const { record } = document;
		if (
			record.mergeCommit === mergeCommit ||
			record.pastMerges?.includes(mergeCommit)
		)
			return document;
		const next = advance(document, {
			id: `merge:${id}`,
			type: "merged",
			pullRequest,
			head,
			mergeCommit,
			...(mergedBy !== undefined && { mergedBy }),
		});
		// Without a record nobody would check it, so nothing else may follow.
		if (next.result.kind !== "applied")
			throw Error(
				`Pull request ${pullRequest} was merged, but its ticket cannot take that: ${next.result.kind}`,
			);
		return next.document;
	}

	/** Frees the turn, and remembers on the place what came of it. */
	function freed(
		line: Line,
		id: string,
		outcome: Pick<Place, "refused" | "mergedBehind">,
	): Line {
		const { merging, ...rest } = line;
		if (merging?.id !== id) return line;
		const { ticket, pullRequest } = merging;
		return {
			...rest,
			places: rest.places.map((place) =>
				place.ticket === ticket && place.pullRequest === pullRequest
					? { ...place, ...outcome }
					: place,
			),
		};
	}
	const refusalOf = ({ head, onto }: Merging, why: string) => {
		const at = now().toISOString();
		return { head, onto, at, why: auditText(why) };
	};

	const ended = (
		document: TicketDocument,
		{ id }: Merging,
		end: MergeEnd,
		passed: string[] | undefined,
	) =>
		logged(document, {
			type: "merge-ended",
			at: now().toISOString(),
			id,
			outcome: end.kind satisfies MergeOutcome,
			...(end.kind === "merged" && {
				mergeCommit: end.mergeCommit,
				...(end.mergedBy !== undefined && { by: end.mergedBy }),
			}),
			...(passed && { checks: passed.map(auditText) }),
			...("why" in end && { detail: auditText(end.why) }),
			...("heldBy" in end &&
				end.heldBy && { heldBy: switchBehind(end.heldBy) }),
		});

	/**
	 * The ticket for whose merge a commit was made. `isJudged` says that the
	 * factory knows its result, or still waits for it.
	 */
	async function findOwn(
		commit: string,
	): Promise<{ ticket: number; isJudged: boolean } | undefined> {
		const snapshot = await store.snapshot();
		const { places } = await loadLine(snapshot);
		for (const ticket of ticketsIn(snapshot).reverse()) {
			const { document } = await load(snapshot, ticket);
			const { mergeCommit, pastMerges } = document?.record ?? {};
			if (pastMerges?.includes(commit)) return { ticket, isJudged: true };
			if (!document || mergeCommit !== commit) continue;
			return {
				ticket,
				isJudged:
					hasResult(document) ||
					document.record.state === "completed" ||
					(places.some((place) => place.ticket === ticket) &&
						!isReleased(document, undefined)),
			};
		}
		return undefined;
	}

	return {
		order,
		noteShown,
		plan,
		isStillReady,
		settle,
		findOwn,
		noteClosing,
		hasPersonDecided,
	};
}
