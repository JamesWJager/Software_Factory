import {
	byTurn,
	type InLine,
	type Turn,
	type ticketOrchestrator,
} from "../../claims/src/index.js";
import type { ProjectConfig } from "../../config/src/index.js";
import type { TicketRecord } from "../../lifecycle/src/index.js";
import { authorize, coversMerging } from "../../policy/src/index.js";
import { messageOf } from "./handoff.js";

export type BranchComparer = {
	/** The latest commit of the default branch, if this one does not have it. */
	missing(head: string): Promise<string | undefined>;
};
/** Brings the branch of a finished change up to date with the default branch. */
export type BranchUpdater = BranchComparer & {
	bringUpToDate(
		record: TicketRecord,
		onto: string,
	): Promise<"updated" | "moved" | "conflict" | "refused">;
	commentOnce(pullRequest: number, key: string, text: string): Promise<void>;
	difference(head: string): Promise<{ paths: string[] }>;
};

/** A change, and the latest commit of the default branch that it lacks. */
type Behind = InLine & { onto: string };

/** A commit of a change that conflicts with this one of the default branch. */
export type Conflict = Pick<Behind, "ticket" | "head" | "onto" | "pullRequest">;

const isFinished = ({ state }: InLine) =>
	state === "ready-to-merge" || state === "needs-approval";

/** Those whose turn to merge comes first, and then all others as they are. */
const inTurn = (line: InLine[], turnOf: (change: InLine) => Turn | undefined) =>
	line
		.map((change) => ({ change, turn: turnOf(change) }))
		.sort(({ turn: a }, { turn: b }) =>
			a && b ? byTurn(a, b) : Number(!a) - Number(!b),
		)
		.map(({ change }) => change);

/**
 * Keeps finished pull requests up to date, for projects that want this. Every
 * update costs a new round of checks and reviews, and only one pull request can
 * be merged at a time. So the factory updates one, the next in the order of
 * merges where there is one, and leaves the others behind until that one is
 * merged. Merging is a step of its own.
 */
export function updateSteps(options: {
	config: ProjectConfig;
	factory: ReturnType<typeof ticketOrchestrator>;
	pulls: BranchUpdater;
}) {
	const { config, factory, pulls } = options;
	const { requireUpToDate = false, maxUpdates = 0 } = config.pullRequests ?? {};

	/** Brings the next finished change up to date, if it is behind. */
	async function updateNext(runId: string): Promise<string | undefined> {
		if (!requireUpToDate) return undefined;
		const order = coversMerging(config)
			? await factory.mergeOrder()
			: undefined;
		// What comes of that merge can put everything else behind.
		if (order?.merging) return undefined;
		const { line: found, problems } = await factory.changesInLine();
		const turnOf = ({ ticket }: InLine) =>
			order?.turns.find((turn) => turn.ticket === ticket);
		const line = order
			? inTurn(found, turnOf).filter(
					// The repair of something that works again has to wait as well.
					(change) => !order.isPaused || turnOf(change)?.isRepair,
				)
			: found;
		const notes: string[] = [];
		const left = (ticket: number, message: string) =>
			void notes.push(`#${ticket} is left out: ${message}`);
		for (const { ticket, message } of problems) left(ticket, message);
		const answer = () => notes.join("\n") || undefined;

		const ignored: number[] = [];
		let begun: InLine | undefined;
		for (const change of line) {
			// What was merged last is not known to work yet.
			if (!change.isBegun && change.state !== "verifying") continue;
			if (await isGone(change)) {
				left(change.ticket, "Its issue is gone");
				ignored.push(change.ticket);
				continue;
			}
			// Another one goes through its checks and reviews.
			if (!isFinished(change)) return answer();
			begun = change;
		}
		// Whoever has to approve a change should see the commit they can merge, so
		// those come last.
		for (const state of ["ready-to-merge", "needs-approval"]) {
			const behind: Behind[] = [];
			for (const change of begun ? [begun] : line) {
				if (change.state !== state || ignored.includes(change.ticket)) continue;
				try {
					const onto = await pulls.missing(change.head);
					const turn = turnOf(change);
					if (onto !== undefined) behind.push({ ...change, onto });
					// Nobody can merge this one before something about it changes.
					else if (turn?.refused?.head === change.head) continue;
					// This one can be merged as it is, which puts the others behind.
					else if (!(await isGone(change))) return answer();
				} catch (error) {
					left(change.ticket, messageOf(error));
				}
			}
			for (const change of behind)
				try {
					if (!(await isPossible(change))) continue;
					const note = await bringUpToDate(change, runId, ignored);
					if (note === undefined) continue;
					notes.push(note);
					return answer();
				} catch (error) {
					left(change.ticket, messageOf(error));
				}
		}
		return answer();
	}

	/**
	 * Whether nothing can move a ticket on any more, so that nobody waits for it.
	 * A passing fault says nothing about that.
	 */
	async function isGone({ ticket }: InLine) {
		try {
			await factory.sync(ticket);
			return false;
		} catch (error) {
			return (error as { kind?: unknown }).kind === "not-found";
		}
	}

	/** Asks for a person where the factory does nothing more. */
	async function isPossible({
		head,
		updates,
		pullRequest,
		isInterrupted,
	}: InLine) {
		if (isInterrupted) return true;
		const last = updates.at(-1);
		if (last?.head === head && last.refused) {
			await pulls.commentOnce(
				pullRequest,
				`update-refused-${head}`,
				"This pull request is finished but behind the default branch, and GitHub did not let the factory update it. That usually happens when a workflow file changed there, which only a person may bring in. Press **Update branch**. The checks and reviews then run again.",
			);
			return false;
		}
		return isWithinLimit({ head, updates, pullRequest });
	}

	/** Also asks for a person once the project's limit is reached. */
	async function isWithinLimit({
		head,
		updates,
		pullRequest,
	}: Pick<InLine, "head" | "updates" | "pullRequest">) {
		// A person did what GitHub refused.
		const { length } = updates.filter(({ refused }) => !refused);
		if (length < maxUpdates) return true;
		await pulls.commentOnce(
			pullRequest,
			`update-limit-${head}`,
			`The factory brought this pull request up to date, or had a conflict in it settled, ${maxUpdates === 1 ? "once" : `${maxUpdates} times`}. The default branch moved on each time before it was merged. The factory stops here, because every time costs new reviews. When you are ready to merge, press **Update branch**, or merge the default branch yourself if GitHub shows a conflict. The checks and reviews then run again.`,
		);
		return false;
	}

	async function bringUpToDate(
		change: Behind,
		runId: string,
		ignored: number[],
	): Promise<string | undefined> {
		const { ticket, head, onto, pullRequest } = change;
		// Somebody may have merged, approved or changed it just now.
		await factory.sync(ticket);
		if (!(await factory.beginUpdate({ ticket, head, onto, ignored })))
			return undefined;
		const { record } = await factory.read(ticket);
		if (record?.head !== head) return undefined;
		const outcome = await pulls.bringUpToDate(record, onto);
		if (outcome === "conflict") return giveBack(change, runId);
		if (outcome === "refused") {
			await factory.refuseUpdate(ticket, head);
			const last = { ...change.updates.at(-1), at: "", head, onto };
			await isPossible({
				...change,
				isInterrupted: false,
				updates: [{ ...last, refused: true }],
			});
			return `Only a person can bring #${ticket} up to date`;
		}
		// Its new commit starts the checks and reviews again.
		await factory.sync(ticket);
		if (outcome === "moved") {
			// Either somebody pushed, or another job made this very update.
			const { record: now } = await factory.read(ticket);
			if (now?.head && now.head !== head)
				if ((await pulls.missing(now.head)) === onto)
					await factory.refuseUpdate(ticket, head);
			return `#${ticket} has a new commit`;
		}
		await pulls.commentOnce(
			pullRequest,
			`update-${onto}`,
			`The default branch moved on, so the factory merged its commit ${onto} into this pull request. The checks and reviews run again on the result, and an earlier approval no longer counts, even if GitHub still shows it.`,
		);
		return `#${ticket} is brought up to date`;
	}

	/** Gives a conflict to the author, or to a person where no agent can do it. */
	async function giveBack(
		{ ticket, head, onto, pullRequest }: Conflict,
		runId: string,
	): Promise<string | undefined> {
		const why = await whyNoAgent(head);
		// Whoever pushed just now may have settled it.
		await factory.sync(ticket);
		const isGiven = await factory.returnConflict({
			...{ ticket, head, onto },
			// Several jobs of one run can each find a conflict of another commit.
			id: `conflict:${runId}:${head}`,
			reason:
				why &&
				`Pull request ${pullRequest} and the default branch change the same lines, and ${why}. Resolve the conflict on the pull request, and then add \`ready-for-agent\` yourself`,
		});
		if (!isGiven) return undefined;
		if (why) return `#${ticket} conflicts with the default branch`;
		await pulls.commentOnce(
			pullRequest,
			`update-conflict-${head}`,
			`The default branch and this pull request changed the same lines, so GitHub cannot merge them. The agent who wrote the change resolves the conflict with commit ${onto}. The checks and reviews then run again.`,
		);
		return `#${ticket} goes back to its author, because it conflicts with the default branch`;
	}

	/**
	 * Has somebody settle a conflict that kept GitHub from merging a change. An
	 * agent does it as often as the factory may bring a change up to date.
	 */
	async function settleConflict(
		change: Conflict,
		runId: string,
	): Promise<string | undefined> {
		const { updates } = await factory.read(change.ticket);
		return (await isWithinLimit({ ...change, updates }))
			? giveBack(change, runId)
			: `#${change.ticket} conflicts with the default branch again, and a person has to resolve that`;
	}

	/** Why no agent can resolve a conflict, before anybody pays for a run. */
	async function whyNoAgent(head: string) {
		if (!authorize(config, "implementer", "edit-files").allowed)
			return "the autonomy level does not let an agent resolve that";
		const { paths } = await pulls.difference(head);
		return paths.some((path) => /^\.github\/workflows\//i.test(path))
			? "the pull request changes a workflow file, which no agent may publish"
			: undefined;
	}

	return { updateNext, settleConflict };
}
