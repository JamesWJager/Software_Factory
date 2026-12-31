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

	/** The change whose turn it is, with the commit that it lacks. */
	async function next(): Promise<{
		change?: InLine & { onto: string };
		problems: string[];
	}> {
		const problems: string[] = [];
		const line = await factory.changesInLine();
		const begun = line.find(({ isBegun }) => isBegun);
		// Another one goes through its checks and reviews. Whoever has to approve
		// a change should see the commit they can merge, so those come last.
		const steps = begun
			? [[begun]]
			: ["ready-to-merge", "needs-approval"].map((state) =>
					line.filter((other) => other.state === state),
				);
		if (begun && !isFinished(begun)) return { problems };
		// What was merged last is not known to work yet.
		if (line.some(({ state }) => state === "verifying")) return { problems };
		for (const changes of steps) {
			const behind: (InLine & { onto: string })[] = [];
			for (const change of changes)
				try {
					const onto = await pulls.missing(change.head);
					if (onto === undefined) return { problems };
					behind.push({ ...change, onto });
				} catch (error) {
					problems.push(`#${change.ticket}: ${messageOf(error)}`);
				}
			for (const change of behind)
				if (await isPossible(change)) return { change, problems };
		}
		return { problems };
	}

	async function isPossible({ head, updates, pullRequest, isBegun }: InLine) {
		if (isBegun) return true;
		const last = updates.at(-1);
		if (last?.head === head && last.refused) return false;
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

	/** Brings the next finished change up to date, if it is behind. */
	async function updateNext(runId: string): Promise<string | undefined> {
		if (!requireUpToDate) return undefined;
		const { change, problems } = await next();
		const notes = problems.map((what) => `Cannot be compared: ${what}`);
		if (change) notes.push((await bringUpToDate(change, runId)) ?? "");
		return notes.filter(Boolean).join("\n") || undefined;
	}

	async function bringUpToDate(
		change: InLine & { onto: string },
		runId: string,
	): Promise<string | undefined> {
		const { ticket, head, onto, pullRequest } = change;
		// Somebody may have merged, approved or changed it just now.
		await factory.sync(ticket);
		if (!(await factory.beginUpdate({ ticket, head, onto }))) return undefined;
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
			await pulls.commentOnce(
				pullRequest,
				`update-refused-${head}`,
				"This pull request is finished but behind the default branch, and GitHub did not let the factory update it. That usually happens when a workflow file changed there, which only a person may bring in. Press **Update branch**. The checks and reviews then run again.",
			);
			return `Only a person can bring #${ticket} up to date`;
		}
		// Its new commit starts the checks and reviews again.
		await factory.sync(ticket);
		if (outcome === "moved") return `#${ticket} has a new commit`;
		await pulls.commentOnce(
			pullRequest,
			`update-${onto}`,
			`The default branch moved on, so the factory merged its commit ${onto} into this pull request. The checks and reviews run again on the result, and an earlier approval no longer counts.`,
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
