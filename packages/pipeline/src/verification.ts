import type { ticketOrchestrator } from "../../claims/src/index.js";
import type { ProjectConfig } from "../../config/src/index.js";
import type { ProjectCheck } from "../../contracts/src/index.js";
import { unlessHeldBack } from "../../switches/src/index.js";
import { canStillWait, judgeChecks } from "./gate.js";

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
	/** Whether a later commit has none of what a merge changed any more. */
	isUndone(mergeCommit: string, later: string): Promise<boolean>;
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
		const { state, skipped, incomplete } = judgeChecks(config, checks);
		const named = (wanted: ProjectCheck["state"]) =>
			checks.filter((c) => c.state === wanted).map(({ name }) => name);
		return {
			commit,
			checks,
			/** Skipped checks show nothing, so they prove nothing. */
			isProof: state === "passed" && !skipped.length,
			isRunning: named("pending").length > 0,
			passed: named("passed"),
			failed: named("failed"),
			canStillEnd: incomplete.length > 0,
			withoutResult: [
				...new Set([...incomplete, ...named("skipped"), ...named("pending")]),
			],
		};
	};
	type Look = Awaited<ReturnType<typeof look>>;

	/** Decides about a merge as soon as its checks allow it. */
	async function verify(ticket: number, runId: string): Promise<string> {
		const { record, verifications, open } = await factory.read(ticket);
		if (!record?.mergeCommit) return `#${ticket} has no merge to verify`;
		if (!open && (await factory.hasPersonClosed(ticket)))
			return `#${ticket} was closed by a person`;
		const { mergeCommit, head, state } = record;
		const isFirst = state === "verifying";
		if (!isFirst && state !== "ready-for-human")
			return `#${ticket} is not being verified`;

		const id = `verify:${runId}`;
		const conclude = async (passed: boolean, { commit, checks }: Look) => {
			await factory.verify({ ticket, id, mergeCommit, passed, commit, checks });
			return `Verification of #${ticket}: ${passed ? "passed" : "failed"}`;
		};
		/** A person decides, and later results can still settle it. */
		const giveUp = async (reason: string) => {
			if (!isFirst) return `#${ticket} still waits for a repair`;
			await factory.record(ticket, { id, type: "escalated", reason });
			return `#${ticket}: ${reason}`;
		};

		const latest = await pulls.latestWith(mergeCommit);
		if (!latest)
			return giveUp(
				`The merged commit ${mergeCommit} is not on the development branch, so nothing there shows that this work is done`,
			);
		const merged = await look(mergeCommit, isFirst);
		if (merged.isProof) return conclude(true, merged);
		// Checks of the pull request count for a merge that added nothing else.
		if (!merged.checks.length && head !== undefined) {
			const isSame = await pulls.haveSameFiles(mergeCommit, head);
			const proposed = isSame ? await look(head) : undefined;
			if (proposed?.isProof) return conclude(true, proposed);
		}

		const known = verifications
			.filter((v) => v.mergeCommit === mergeCommit && !v.passed)
			.flatMap(({ checks }) =>
				checks.filter((c) => c.state === "failed").map(({ name }) => name),
			);
		// Everything that fails belongs into one report, so let all of it end.
		if (
			!merged.isRunning &&
			merged.failed.some((name) => !known.includes(name))
		)
			return conclude(false, merged);

		// A later commit can show it too, if it ran whatever failed before.
		const later = latest === mergeCommit ? undefined : await look(latest);
		const isRepaired =
			later?.isProof &&
			[...known, ...merged.failed].every((name) => later.passed.includes(name));
		if (later && isRepaired)
			return (await pulls.isUndone(mergeCommit, latest))
				? giveUp(
						`The development branch has none of the changes of ${mergeCommit} any more. Close the ticket, or hand it back to do the work again`,
					)
				: conclude(true, later);

		const wait = merged.isRunning
			? "pending"
			: merged.canStillEnd
				? "incomplete"
				: undefined;
		if (
			isFirst &&
			wait &&
			(await canStillWait(factory, ticket, mergeCommit, wait))
		)
			return `#${ticket} waits for the checks of its merge`;
		return giveUp(
			`Nobody has verified the merged commit ${mergeCommit}, because ${
				merged.withoutResult.length
					? `these checks gave no result: ${merged.withoutResult.join(", ")}`
					: "the project ran no checks on it"
			}. The ticket closes by itself once they pass on the development branch. You can also check the work and close it`,
		);
	}

	/** Looks at every merge that is not verified, or whose checks failed. */
	async function verifyAll(runId: string) {
		const notes: string[] = [];
		const failures: { ticket: number; message: string }[] = [];
		for (const ticket of await factory.unverified())
			await verify(ticket, runId).then(
				(note) => notes.push(note),
				(error) => {
					const { message } = unlessHeldBack(error) as Error;
					failures.push({ ticket, message });
				},
			);
		return { notes, failures };
	}

	return { verify, verifyAll };
}
