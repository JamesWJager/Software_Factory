import {
	activePauses,
	noticeOf,
	type Pause,
	pauseOf,
	unshownPauses,
	withPause,
} from "../../breakers/src/index.js";
import { unlessHeldBack } from "../../switches/src/index.js";
import {
	changeOperations,
	load,
	loadOperations,
	ticketsIn,
} from "./documents.js";
import type { Gate, StateStore, TicketTracker } from "./ports.js";

/**
 * Shows people what is paused and lets them end it. The records decide, so a
 * pause holds even while GitHub does not show it yet.
 */
export function pauseKeeper(options: {
	store: StateStore;
	tracker: Pick<
		TicketTracker,
		"openOnce" | "closing" | "reopen" | "commentOnce"
	>;
	gate?: Gate | undefined;
	now: () => Date;
	wait: (milliseconds: number) => Promise<void>;
}) {
	const { store, tracker, gate, now, wait } = options;
	const savePause = (
		{ id }: Pause,
		message: string,
		change: Parameters<typeof withPause>[2],
	) =>
		changeOperations(store, wait, `${message} pause ${id}`, (operations) =>
			withPause(operations, id, change),
		);

	/** Brings GitHub in line with what is paused, or no longer is. */
	async function show() {
		const problems: string[] = [];
		const attempt = async <T>(action: () => Promise<T>) => {
			try {
				return await action();
			} catch (error) {
				unlessHeldBack(error);
				problems.push(error instanceof Error ? error.message : String(error));
				return undefined;
			}
		};
		const operations = await loadOperations(await store.snapshot());
		for (const pause of unshownPauses(operations)) {
			const before = problems.length;
			if (pause.operations.includes("merge")) await showGates(pause, attempt);
			// People need the notice to end the pause, whatever else went wrong.
			const notice =
				pause.notice ??
				(
					await attempt(() =>
						tracker.openOnce({
							kind: "pause",
							keys: [pause.id],
							...noticeOf(pause),
							isNotice: true,
						}),
					)
				)?.number;
			const isComplete = problems.length === before;
			await savePause(pause, "Show", {
				notice,
				...(isComplete && { shown: pause.resumed ? "resumed" : "paused" }),
			});
		}
		if (problems.length)
			throw Error(`A pause is not shown completely: ${problems.join("; ")}`);
	}

	/** Holds back every commit that people were told they can merge, or lets go. */
	async function showGates(
		cause: Pause,
		attempt: (action: () => Promise<void>) => Promise<void>,
	) {
		const snapshot = await store.snapshot();
		// Another pause may hold them by now. Then that one is what they show.
		const active = pauseOf(await loadOperations(snapshot), "merge");
		const { id, at } = active ?? {
			id: cause.id,
			at: (cause.resumed ?? cause).at,
		};
		for (const ticket of ticketsIn(snapshot)) {
			const { document } = await load(snapshot, ticket);
			const { state, head, approvedBy } = document?.record ?? {};
			if (state !== "ready-to-merge" || !head || document?.isRepair) continue;
			await attempt(async () =>
				gate?.show({
					head,
					state,
					approvedBy,
					evidence: `${active ? "paused" : "resumed"}-${id}`,
					decidedAt: at,
					isPaused: active !== undefined,
				}),
			);
		}
	}

	/**
	 * Ends a pause if somebody with the authority to closed its notice. Answers
	 * whether this call ended it.
	 */
	async function check(pause: Pause): Promise<boolean> {
		const { notice } = pause;
		if (pause.resumed || notice === undefined) return false;
		const closing = await tracker.closing(notice);
		if (closing === undefined) return false;
		if (closing === "missing") {
			// Nobody could end the pause without it, so there has to be another.
			await savePause(pause, "Replace the notice of", {
				notice: undefined,
				shown: undefined,
			});
			return false;
		}
		const { id, by } = closing;
		if (by === undefined) {
			await tracker.reopen(notice);
			await tracker.commentOnce(
				notice,
				`refused-${id}`,
				"The factory stays paused. Somebody with write access has to close this by hand.",
			);
			return false;
		}
		return changeOperations(
			store,
			wait,
			`End pause ${pause.id}`,
			(operations) =>
				activePauses(operations).some((other) => other.id === pause.id)
					? withPause(operations, pause.id, {
							resumed: { by, at: now().toISOString() },
						})
					: operations,
		);
	}

	/** Looks at an issue that may be the notice of a pause. */
	async function readNotice(
		issue: number,
	): Promise<"resumed" | "unchanged" | undefined> {
		const { pauses } = await loadOperations(await store.snapshot());
		const pause = pauses.find(({ notice }) => notice === issue);
		if (!pause) return undefined;
		const isResumed = await check(pause);
		await show();
		return isResumed ? "resumed" : "unchanged";
	}

	return { show, check, readNotice };
}
