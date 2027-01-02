import {
	type MergeResult,
	type Merging,
	nextToMerge,
	type Order,
	type ticketOrchestrator,
} from "../../claims/src/index.js";
import type { TicketRecord } from "../../lifecycle/src/index.js";
import type { HeldBack, MayStart } from "../../switches/src/index.js";
import { messageOf } from "./handoff.js";
import { needed, type Standing } from "./standing.js";

/** Merges pull requests of the factory, and finds out what became of it. */
export type PullRequestMerger = {
	/** Why this is not what the factory opened for the ticket, if so. */
	whyNotOwn(
		record: TicketRecord,
		pullRequest: number,
	): Promise<string | undefined>;
	/** Fails only if the Git host was not asked at all. */
	merge(merging: Pick<Merging, "ticket" | "pullRequest" | "head">): Promise<
		| Exclude<MergeResult, { kind: "not-merged" }>
		/** The Git host said no to this merge, or to any at the moment. */
		| { kind: "refused" | "unavailable"; why: string }
	>;
	whatBecameOf(
		merging: Pick<Merging, "pullRequest" | "head">,
	): Promise<MergeResult>;
};

const minute = 60_000;
/** A merge that was planned longer ago than this is not asked for any more. */
const planLasts = 5 * minute;
/** By then, whoever planned a merge has stopped, and GitHub shows its result. */
const answerTakes = 15 * minute;
/** Pull requests that one job looks at, in case GitHub refuses some. */
const mostTries = 5;

/** Merges finished pull requests of the factory, one at a time. */
export function mergeSteps(options: {
	factory: ReturnType<typeof ticketOrchestrator>;
	pulls: PullRequestMerger;
	standing: Standing;
	mayStart: MayStart;
}) {
	const { factory, pulls, standing, mayStart } = options;
	const named = ({ pullRequest }: { pullRequest: number }) =>
		`pull request ${pullRequest}`;

	/**
	 * Merges the pull request whose turn it is, if nothing holds it back. What
	 * became of an earlier merge is settled first, whatever is allowed by now.
	 */
	async function mergeNext(runId: string): Promise<string | undefined> {
		const order = await factory.mergeOrder();
		if (!order) return undefined;
		const notes = order.merging
			? [await settleEarlier(order.merging, order)]
			: [];
		if (standing.isAllowed)
			for (let attempt = 1; attempt <= mostTries; attempt++) {
				const { note, isDone } = await tryNext(
					`${runId}.${attempt}`,
					attempt > 1 || order.merging ? await factory.mergeOrder() : order,
				);
				if (note !== undefined) notes.push(note);
				if (isDone) break;
			}
		return notes.join("\n") || undefined;
	}

	/** Finds out what became of a merge whose job did not write that down. */
	async function settleEarlier(merging: Merging, order: Order) {
		const { ticket, at, isStuck } = merging;
		const turn = order.turns.find((found) => found.ticket === ticket);
		const found = await pulls.whatBecameOf(merging);
		if (found.kind === "merged") {
			await factory.settleMerge(merging, found);
			return `The merge of ${named(merging)} had gone through`;
		}
		// Its job may still be at work, and GitHub may not show everything yet.
		if (Date.now() - Date.parse(at) < answerTakes)
			return `The merge of ${named(merging)} has no result yet`;
		if (found.kind === "not-merged") {
			await factory.settleMerge(merging, found);
			return `Nothing came of the merge of ${named(merging)}`;
		}
		const hasPersonLooked =
			!turn || turn.isOver || (isStuck && turn.state !== "ready-for-human");
		if (hasPersonLooked) {
			await factory.settleMerge(merging, { kind: "settled-by-person" });
			return `A person settled the merge of ${named(merging)}`;
		}
		await factory.settleMerge(merging, found);
		return `Nobody knows what became of the merge of ${named(merging)}: ${found.why}`;
	}

	/** Tries the one that is next. `isDone` says that no other may follow now. */
	async function tryNext(
		id: string,
		order: Order | undefined,
	): Promise<{ note?: string; isDone: boolean }> {
		const { latest: onto, hasNewSettings } = await standing.target();
		const next = order && nextToMerge(order, onto, new Date());
		if (!next) return { isDone: true };
		if (hasNewSettings)
			return {
				note: "The project's settings changed since this job started, so the next one merges",
				isDone: true,
			};
		const reasons = [
			...(await standing.settingReasons()),
			...(await standing.targetReasons(onto, { isNew: true }))(next),
		];
		if (reasons.length)
			return {
				note: `#${next.ticket} is next, but not merged now: ${reasons.map(({ what, why }) => `${what}: ${why}`).join(" ")}`,
				isDone: true,
			};
		// Somebody may have changed, approved or merged it just now.
		await factory.sync(next.ticket);
		const { ticket, pullRequest, head } = next;
		const merging = await factory.planMerge({
			...{ id, ticket, pullRequest, head, onto },
			target: standing.branch,
		});
		return merging ? merge(merging) : { isDone: false };
	}

	/** Asks for one planned merge, after a last look at all it rests on. */
	async function merge(merging: Merging) {
		const { ticket } = merging;
		const withdraw = (why: string, heldBy?: HeldBack["found"]) =>
			factory.settleMerge(merging, {
				...{ kind: "withdrawn", why },
				...(heldBy && { heldBy }),
			});
		let look: Awaited<ReturnType<typeof lookAgain>>;
		let answer: Awaited<ReturnType<typeof pulls.merge>>;
		try {
			look = await lookAgain(merging);
			if ("problem" in look) {
				const { problem, heldBy, isLasting } = look;
				if (isLasting)
					await factory.settleMerge(merging, { kind: "refused", why: problem });
				else await withdraw(problem, heldBy);
				// So that its ticket says what changed, and another one can go on.
				await factory.sync(ticket);
				return {
					note: `#${ticket} is not merged: ${problem}`,
					isDone: false,
				};
			}
			answer = await pulls.merge(merging);
		} catch (error) {
			// GitHub was not asked, so nothing has to wait for an answer.
			await withdraw(messageOf(error)).catch(() => {});
			throw error;
		}
		switch (answer.kind) {
			case "merged":
				await factory.settleMerge(merging, answer, look);
				return {
					note: `Merged ${named(merging)} for #${ticket}`,
					isDone: true,
				};
			case "unknown":
				// The records say that it is under way. A later start settles that.
				return {
					note: `GitHub's answer to the merge of ${named(merging)} got lost: ${answer.why}`,
					isDone: true,
				};
			case "unavailable":
				await withdraw(answer.why);
				return {
					note: `GitHub takes no merge at the moment: ${answer.why}`,
					isDone: true,
				};
			case "refused":
				await factory.settleMerge(
					merging,
					{ kind: "refused", why: `GitHub said "${answer.why}"` },
					look,
				);
				// Somebody may have merged or changed it at that very moment.
				await factory.sync(ticket);
				return {
					note: `GitHub did not merge ${named(merging)}: ${answer.why}`,
					isDone: false,
				};
		}
	}

	/**
	 * Reads everything again that the merge rests on, the switch last. A change
	 * that arrived since the plan stops it here.
	 */
	async function lookAgain(merging: Merging): Promise<
		| { passed: string[] }
		| {
				problem: string;
				heldBy?: HeldBack["found"];
				/** Looking again does not help, so the others go ahead. */
				isLasting?: true;
		  }
	> {
		const { ticket, pullRequest, onto, at } = merging;
		const { record } = await factory.read(ticket);
		const notOwn = record
			? await pulls.whyNotOwn(record, pullRequest)
			: "its ticket is gone";
		if (notOwn) return { problem: notOwn, isLasting: true };
		const ready = await factory.isStillReady(merging);
		if ("problem" in ready) return ready;
		const { latest, hasNewSettings } = await standing.target();
		if (latest !== onto || hasNewSettings)
			return { problem: `${standing.branch} moved on meanwhile` };
		const [reason] = await standing.ruleReasons();
		if (reason) return { problem: `${reason.what}: ${reason.why}` };
		for (const operation of needed) {
			const { refusal } = await mayStart(operation);
			if (refusal) return { problem: refusal.message, heldBy: refusal.found };
		}
		return Date.now() - Date.parse(at) < planLasts
			? ready
			: { problem: "the last look took too long" };
	}

	return { mergeNext };
}
