import type { ticketOrchestrator } from "../../claims/src/index.js";
import type { ProjectConfig } from "../../config/src/index.js";
import type { ProjectCheck } from "../../contracts/src/index.js";
import { judgeChecks, longestWait } from "./gate.js";

/** What the project's own checks say after a merge. */
export type ResultReader = {
	checks(
		commit: string,
		options?: { isNew?: boolean },
	): Promise<ProjectCheck[]>;
};
/** Where a merged commit stands on the development branch. */
export type HistoryReader = {
	/** Whether two commits have exactly the same files. */
	haveSameFiles(one: string, other: string): Promise<boolean>;
	/** The latest commit of the development branch, if it contains this one. */
	latestWith(commit: string): Promise<string | undefined>;
};

/** Checks merged work before its ticket is closed. No agent takes part. */
export function verificationSteps(options: {
	config: ProjectConfig;
	factory: ReturnType<typeof ticketOrchestrator>;
	pulls: HistoryReader;
	results: ResultReader;
}) {
	const { config, factory, pulls, results } = options;
	const look = async (commit: string, isNew = false) => {
		const checks = await results.checks(commit, { isNew });
		return { commit, checks, verdict: judgeChecks(config, checks) };
	};

	/** Decides about a merge as soon as its checks allow it. */
	async function verify(ticket: number, runId: string): Promise<string> {
		const { record } = await factory.read(ticket);
		if (!record?.mergeCommit) return `#${ticket} has no merge to verify`;
		const { mergeCommit, head, state } = record;
		const id = `verify:${runId}`;
		const conclude = async (
			passed: boolean,
			{ commit, checks }: Awaited<ReturnType<typeof look>>,
		) => {
			await factory.verify({ ticket, id, mergeCommit, passed, commit, checks });
			return `Verification of #${ticket}: ${passed ? "passed" : "failed"}`;
		};

		let found = await look(mergeCommit, state === "verifying");
		if (state === "ready-for-human") {
			// Somebody may have repaired it since, there or in a later commit.
			if (found.verdict.state !== "passed") {
				const latest = await pulls.latestWith(mergeCommit);
				if (latest) found = await look(latest);
			}
			return isProof(found.verdict)
				? conclude(true, found)
				: `#${ticket} still waits for a repair`;
		}
		if (state !== "verifying") return `#${ticket} is not being verified`;
		// Checks of the pull request count for a merge that added nothing else.
		if (
			found.verdict.state === "none" &&
			head !== undefined &&
			(await pulls.haveSameFiles(mergeCommit, head))
		)
			found = await look(head);

		const { verdict } = found;
		if (isProof(verdict)) return conclude(true, found);
		if (verdict.state === "failed") return conclude(false, found);
		if (verdict.state === "pending" || verdict.state === "incomplete") {
			const since = await factory.waitForChecks(ticket, mergeCommit);
			const waited = (Date.now() - since.getTime()) / 3_600_000;
			if (waited < longestWait[verdict.state])
				return `#${ticket} waits for the checks of its merge`;
		}
		const reason = `Nobody has verified the merged commit ${mergeCommit}, because ${
			verdict.state === "none"
				? "the project ran no checks on it"
				: `these checks gave no result: ${[...verdict.incomplete, ...verdict.skipped].join(", ") || "those still running"}`
		}. The ticket closes by itself once they pass on the development branch. You can also check the work and close it`;
		await factory.record(ticket, { id, type: "escalated", reason });
		return `#${ticket}: ${reason}`;
	}

	/** Looks at every merge that is not verified, or whose checks failed. */
	async function verifyAll(runId: string): Promise<string> {
		const notes: string[] = [];
		const failures: string[] = [];
		for (const ticket of await factory.unverified())
			await verify(ticket, runId).then(
				(note) => notes.push(note),
				(error: Error) => failures.push(`#${ticket}: ${error.message}`),
			);
		if (failures.length)
			throw Error(`Some merges could not be verified:\n${failures.join("\n")}`);
		return notes.join("\n") || "No merge waits for verification";
	}

	return { verify, verifyAll };
}

/** Whether checks show that a commit works. Skipped ones show nothing. */
const isProof = ({ state, skipped }: ReturnType<typeof judgeChecks>) =>
	state === "passed" && !skipped.length;
