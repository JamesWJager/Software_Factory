import type { InLine, ticketOrchestrator } from "../../claims/src/index.js";
import type { ProjectConfig } from "../../config/src/index.js";
import type { TicketRecord } from "../../lifecycle/src/index.js";
import { authorize } from "../../policy/src/index.js";
import { messageOf } from "./handoff.js";

/** Brings the branch of a finished change up to date with the default branch. */
export type BranchUpdater = {
	/** The latest commit of the default branch, if this one does not have it. */
	missing(head: string): Promise<string | undefined>;
	bringUpToDate(
		record: TicketRecord,
		onto: string,
	): Promise<"updated" | "moved" | "conflict" | "refused">;
	commentOnce(pullRequest: number, key: string, text: string): Promise<void>;
	difference(head: string): Promise<{ paths: string[] }>;
};

/** A change, and the latest commit of the default branch that it lacks. */
type Behind = InLine & { onto: string };

const isFinished = ({ state }: InLine) =>
	state === "ready-to-merge" || state === "needs-approval";

/**
 * Keeps finished pull requests up to date, for projects that want this. Every
 * update costs a new round of checks and reviews, and only one pull request can
 * be merged at a time. So the factory updates one and leaves the others behind
 * until that one is merged. Merging stays a decision of people.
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
		const { line, problems } = await factory.changesInLine();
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
					if (onto !== undefined) behind.push({ ...change, onto });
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
		// A person did what GitHub refused.
		const { length } = updates.filter(({ refused }) => !refused);
		if (length < maxUpdates) return true;
		await pulls.commentOnce(
			pullRequest,
			`update-limit-${head}`,
			`The factory brought this pull request up to date ${maxUpdates === 1 ? "once" : `${maxUpdates} times`}, and the default branch moved on each time before somebody merged it. It stops here, because every update costs new reviews. When you are ready to merge, press **Update branch**, or merge the default branch yourself if GitHub shows a conflict. The checks and reviews then run again.`,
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
		if (outcome === "conflict") {
			const why = await whyNoAgent(head);
			if (why) {
				await factory.record(ticket, {
					id: `conflict:${runId}`,
					type: "escalated",
					reason: `Pull request ${pullRequest} and the default branch change the same lines, and ${why}. Resolve the conflict on the pull request, and then add \`ready-for-agent\` yourself`,
				});
				return `#${ticket} conflicts with the default branch`;
			}
			await factory.returnConflict({ ticket, id: `conflict:${runId}`, head });
			await pulls.commentOnce(
				pullRequest,
				`update-conflict-${head}`,
				`The default branch and this pull request changed the same lines, so GitHub cannot merge them. The agent who wrote the change resolves the conflict with commit ${onto}. The checks and reviews then run again.`,
			);
			return `#${ticket} goes back to its author, because it conflicts with the default branch`;
		}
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

	/** Why no agent can resolve a conflict, before anybody pays for a run. */
	async function whyNoAgent(head: string) {
		if (!authorize(config, "implementer", "edit-files").allowed)
			return "the autonomy level does not let an agent resolve that";
		const { paths } = await pulls.difference(head);
		return paths.some((path) => /^\.github\/workflows\//i.test(path))
			? "the pull request changes a workflow file, which no agent may publish"
			: undefined;
	}

	return { updateNext };
}
