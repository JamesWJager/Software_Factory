import { pauseOf } from "../../breakers/src/index.js";
import type { TicketEvent, Transition } from "../../lifecycle/src/index.js";
import { type HeldBack, unlessHeldBack } from "../../switches/src/index.js";
import { auditText, type MergeOutcome, switchBehind } from "./audit.js";
import {
	change,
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
import type {
	MergeResult,
	Snapshot,
	StateStore,
	TicketTracker,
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
	tracker: Pick<TicketTracker, "read" | "open">;
	wait: (milliseconds: number) => Promise<void>;
	now: () => Date;
	policy: string | undefined;
	/** Whether the autonomy level covers merges. */
	isCovered: boolean;
	update: Save;
	/** Saves without asking whether the factory may work. */
	saveAnyway: Save;
	advance(
		document: TicketDocument,
		event: TicketEvent,
	): { result: Transition; document: TicketDocument };
	missedEvent(
		document: TicketDocument,
		onPassed: (checks: string[]) => void,
	): Promise<TicketEvent | undefined>;
}) {
	const { store, tracker, wait, now, isCovered, advance } = options;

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
				const { record, waiting, verifications, isRepair = false } = document;
				const { state, head, mergeCommit, pullRequest } = record;
				// Whoever closed a ticket decided about it.
				const isOver = !open.includes(ticket) && !(await isOpen(ticket));
				const last = verifications?.findLast(
					(verification) => verification.mergeCommit === mergeCommit,
				);
				// What a failure stops is up to the pause that it can lead to.
				if (mergeCommit && state !== "completed" && !isOver && !last)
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
					isRepair,
					isMerged: !isCurrent || mergeCommit !== undefined,
					isOver: isOver || !isCurrent,
					waitsForChecks: waiting !== undefined && waiting.head === head,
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
		...wanted
	}: Pick<Merging, "id" | "ticket" | "pullRequest" | "head" | "onto"> & {
		/** The name of the branch that it goes into. */
		target: string;
	}): Promise<Merging | undefined> =>
		options.update(wanted.ticket, async (state, base) => {
			const message = `Plan the merge of pull request ${wanted.pullRequest}`;
			const next = nextToMerge(await orderIn(base), wanted.onto, now());
			if (next?.ticket !== wanted.ticket || next.head !== wanted.head)
				return { message, result: undefined };
			const current = known(state, wanted.ticket);
			const { record, reviews = [], authorized, isRepair } = current;
			const { policy } = options;
			const at = now().toISOString();
			const merging = { ...wanted, at };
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
					method: "merge",
					...(record.authorizedBy && { initiator: record.authorizedBy }),
					...(record.approvedBy && { approvedBy: record.approvedBy }),
					...(authorized && { contentDigest: authorized.content }),
					...(policy && { policy }),
					reviews: reviews
						.filter(
							({ head, content, answered, result }) =>
								head === wanted.head &&
								content === authorized?.content &&
								result &&
								!answered,
						)
						.map(({ agent, runId }) => ({ agent, runId })),
					...(isRepair && { isRepair }),
				}),
			};
		});

	/**
	 * Compares a planned merge once more with everything it rests on. Answers
	 * with the checks that passed, or with the reason why it is off.
	 */
	async function isStillReady({
		id,
		ticket,
		head,
	}: Merging): Promise<{ passed: string[] } | { problem: string }> {
		const snapshot = await store.snapshot();
		const { merging } = await loadLine(snapshot);
		if (merging?.id !== id)
			return { problem: "another job settled this merge meanwhile" };
		const state = await load(snapshot, ticket);
		const document = known(state, ticket);
		const { record, isRepair } = document;
		if (pauseOf(state.operations, "merge") && !isRepair)
			return { problem: "merges were paused meanwhile" };
		const problem = "something about the pull request or its ticket changed";
		if (record.state !== "ready-to-merge" || record.head !== head)
			return { problem };
		let passed: string[] | undefined;
		const missed = await options.missedEvent(document, (checks) => {
			passed = checks;
		});
		return missed || !passed ? { problem } : { passed };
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
					line: freed(line, id),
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
						advance(current, {
							id: `merge:${id}:unknown`,
							type: "escalated",
							reason,
						}).document,
						merging,
						end,
						passed,
					),
				};
			}
			return {
				...outcome,
				line: freed(line, id, end.kind === "refused" ? end.why : undefined),
				document: ended(current, merging, end, passed),
			};
		});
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

	/** Frees the turn, and remembers on the place what the Git host refused. */
	function freed(line: Line, id: string, why?: string): Line {
		const { merging, ...rest } = line;
		if (merging?.id !== id) return line;
		const { ticket, pullRequest, head, onto } = merging;
		const at = now().toISOString();
		return why === undefined
			? rest
			: {
					...rest,
					places: rest.places.map((place) =>
						place.ticket === ticket && place.pullRequest === pullRequest
							? { ...place, refused: { head, onto, at, why: auditText(why) } }
							: place,
					),
				};
	}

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

	/** Whether a commit came of the merge for a ticket, which the factory checks. */
	async function isOwn(commit: string) {
		const snapshot = await store.snapshot();
		for (const ticket of ticketsIn(snapshot).reverse()) {
			const { document } = await load(snapshot, ticket);
			const { mergeCommit, pastMerges } = document?.record ?? {};
			if (mergeCommit === commit || pastMerges?.includes(commit)) return true;
		}
		return false;
	}

	return { order, noteShown, plan, isStillReady, settle, isOwn };
}
