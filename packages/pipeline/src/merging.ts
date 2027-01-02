import { randomUUID } from "node:crypto";
import {
	type MergeResult,
	type Merging,
	nextToMerge,
	type Order,
	type ticketOrchestrator,
} from "../../claims/src/index.js";
import type { ProjectConfig } from "../../config/src/index.js";
import type { TicketRecord } from "../../lifecycle/src/index.js";
import type { HeldBack, MayStart } from "../../switches/src/index.js";
import { messageOf } from "./handoff.js";
import { operationsForMerge, type Standing } from "./standing.js";
import type { BranchComparer, Conflict } from "./updating.js";

/** Merges pull requests of the factory, and finds out what became of it. */
export type PullRequestMerger = BranchComparer & {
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
	/**
	 * The latest commit of the default branch, if it and this one changed the
	 * same lines. Nothing also while the Git host does not say.
	 */
	conflictsWith(
		merging: Pick<Merging, "pullRequest" | "head">,
	): Promise<string | undefined>;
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
	config: ProjectConfig;
	factory: ReturnType<typeof ticketOrchestrator>;
	pulls: PullRequestMerger;
	standing: Standing;
	mayStart: MayStart;
	/** Has somebody settle a conflict, and says what happens with it. */
	settleConflict(change: Conflict, runId: string): Promise<string | undefined>;
}) {
	const { factory, pulls, standing, mayStart, settleConflict } = options;
	const { requireUpToDate = false } = options.config.pullRequests ?? {};
	const named = ({ pullRequest }: { pullRequest: number }) =>
		`pull request ${pullRequest}`;

	/**
	 * Merges the pull request whose turn it is, if nothing holds it back. What
	 * became of an earlier merge is settled first, whatever is allowed by now.
	 */
	async function mergeNext(
		runId: string,
		/** The ticket on which something just happened, so a refusal can be over. */
		changed?: number,
	): Promise<string | undefined> {
		const order = await factory.mergeOrder();
		if (!order) return undefined;
		const notes = order.merging ? [await settleEarlier(order.merging)] : [];
		if (standing.isAllowed)
			for (let attempt = 1; attempt <= mostTries; attempt++) {
				const { note, isDone } = await tryNext(
					runId,
					attempt > 1 || order.merging ? await factory.mergeOrder() : order,
					attempt > 1 ? undefined : changed,
					notes,
				);
				if (note !== undefined) notes.push(note);
				if (isDone) break;
			}
		return notes.join("\n") || undefined;
	}

	/** Finds out what became of a merge whose job did not write that down. */
	async function settleEarlier(merging: Merging) {
		const { ticket, at, isStuck } = merging;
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
		// Nobody can have looked before the ticket said what to look for.
		if (isStuck && (await factory.hasPersonDecided(ticket))) {
			await factory.settleMerge(merging, { kind: "settled-by-person" });
			return `A person settled the merge of ${named(merging)}`;
		}
		await factory.settleMerge(merging, found);
		return `Nobody knows what became of the merge of ${named(merging)}: ${found.why}`;
	}

	/**
	 * Finds the one that is next. Where the project wants pull requests to be up
	 * to date, one that is behind waits for that and lets the others go ahead.
	 */
	async function findNext(
		order: Order | undefined,
		about: { onto: string; retries: number | undefined },
		notes: string[],
	) {
		const behind: number[] = [];
		for (;;) {
			const next =
				order && nextToMerge(order, { ...about, now: new Date(), behind });
			const isBehind =
				next !== undefined &&
				(await pulls.missing(next.head).then(
					(latest) => latest !== undefined,
					(error) => {
						// GitHub itself refuses one that has to be up to date and is not.
						notes.push(
							`Nobody knows whether #${next.ticket} is behind: ${messageOf(error)}`,
						);
						return false;
					},
				));
			if (!next || !isBehind || !requireUpToDate)
				return { next, behind, isBehind };
			behind.push(next.ticket);
		}
	}

	/** Tries the one that is next. `isDone` says that no other may follow now. */
	async function tryNext(
		runId: string,
		order: Order | undefined,
		retries: number | undefined,
		notes: string[],
	): Promise<{ note?: string; isDone: boolean }> {
		const { latest: onto, hasNewSettings } = await standing.latestTarget();
		const { next, behind, isBehind } = await findNext(
			order,
			{ onto, retries },
			notes,
		);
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
		const { ticket, pullRequest, head } = next;
		// Somebody may have changed, approved or merged it just now.
		const problem = await factory.sync(ticket).then(
			() => undefined,
			(error) => {
				if (isLasting(error)) return error;
				throw error;
			},
		);
		const merging = await factory.planMerge({
			// Two jobs of one run can both come here.
			id: `${runId}.${randomUUID().slice(0, 8)}`,
			...{ ticket, pullRequest, head, onto, retries, behind, isBehind },
			target: standing.branch,
		});
		if (!merging) return { isDone: false };
		if (!problem) return merge(merging, runId);
		await setAside(merging, problem);
		throw problem;
	}

	/** What GitHub does not show of one must not keep the others waiting. */
	const isLasting = (error: unknown) =>
		["forbidden", "not-found", "invalid"].includes(
			String((error as { kind?: unknown }).kind),
		);
	const setAside = (merging: Merging, error: unknown) =>
		factory.settleMerge(merging, {
			kind: "refused",
			why: `something about it could not be read: ${messageOf(error)}`,
		});

	/** Asks for one planned merge, after a last look at all it rests on. */
	async function merge(merging: Merging, runId: string) {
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
			await (isLasting(error)
				? setAside(merging, error)
				: withdraw(messageOf(error))
			).catch(() => {});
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
			case "refused": {
				const notes = [`GitHub did not merge ${named(merging)}: ${answer.why}`];
				const onto = await pulls.conflictsWith(merging).catch((error) => {
					// It is asked for again later, like any other.
					notes.push(`Nobody knows whether it conflicts: ${messageOf(error)}`);
					return undefined;
				});
				const why =
					onto === undefined
						? `GitHub said "${answer.why}"`
						: `it and \`${standing.branch}\` changed the same lines`;
				await factory.settleMerge(merging, { kind: "refused", why }, look);
				// Somebody may have merged or changed it at that very moment.
				await factory.sync(ticket);
				if (onto !== undefined)
					notes.push(
						(await settleConflict({ ...merging, onto }, runId)) ??
							`#${ticket} changed meanwhile`,
					);
				return { note: notes.join("\n"), isDone: false };
			}
		}
	}

	/**
	 * Reads everything again that the merge rests on. A change that arrived since
	 * the plan stops it here. The branch that the pull request goes into and the
	 * switches come last, because nothing in the request itself names them.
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
		const ready = await factory.isStillReady(merging);
		if ("problem" in ready) return ready;
		const { latest, hasNewSettings } = await standing.latestTarget();
		if (latest !== onto || hasNewSettings)
			return { problem: `${standing.branch} moved on meanwhile` };
		const [reason] = await standing.ruleReasons();
		if (reason) return { problem: `${reason.what}: ${reason.why}` };
		const { record } = await factory.read(ticket);
		const notOwn = record
			? await pulls.whyNotOwn(record, pullRequest)
			: "its ticket is gone";
		if (notOwn) return { problem: notOwn, isLasting: true };
		for (const operation of operationsForMerge) {
			const { refusal } = await mayStart(operation);
			if (refusal) return { problem: refusal.message, heldBy: refusal.found };
		}
		return Date.now() - Date.parse(at) < planLasts
			? ready
			: { problem: "the last look took too long" };
	}

	return { mergeNext };
}
