import type { ticketOrchestrator } from "../../claims/src/index.js";
import type { ProjectConfig } from "../../config/src/index.js";
import { clearingLabel, mergeDecision } from "../../contracts/src/index.js";
import { unlessHeldBack } from "../../switches/src/index.js";
import { judgeChecks } from "./gate.js";
import { messageOf } from "./handoff.js";
import type { ReviewPublisher } from "./review.js";
import { code } from "./texts.js";

/** An open pull request, as far as a clearance depends on it. */
export type Proposal = {
	number: number;
	head: string;
	/** The branch that it comes from, and the repository. A fork can be gone. */
	branch: string;
	repository: string | undefined;
	/** Whether it has the label that asks for a clearance. */
	isLabeled: boolean;
	/** Whether the factory opened it, or another one with the same commit. */
	isFromFactory: boolean;
	isIntoDefault: boolean;
};
/** Who added the label last, unless somebody has taken it off since. */
export type Labeling = {
	/** Tells this act from an earlier or later one. */
	id: string;
	by: string;
	at: Date;
	/** Whether an admin did it by hand, and no App for them. */
	isByAdmin: boolean;
	/** Whether somebody closed the pull request and opened it again since. */
	isReopened: boolean;
};
/** What the Git host says about pull requests that wait for a merge. */
export type Proposals = {
	open(): Promise<Proposal[]>;
	labeling(pullRequest: number): Promise<Labeling | undefined>;
	removeLabel(pullRequest: number): Promise<void>;
	/**
	 * When its branch got the commit it has now, by the Git host's own log. Nothing
	 * when that cannot be read, proves nothing or does not know the commit yet.
	 */
	headSince(pull: Proposal): Promise<Date | undefined>;
	/**
	 * Commits that a branch no longer has since some time, and the last ones of
	 * labeled pull requests that somebody closed or merged.
	 */
	leftSince(time: Date): Promise<string[]>;
	/** Whether the factory made a commit from the work of an agent. */
	isByAgent(head: string): Promise<boolean>;
	/**
	 * Whether somebody above the repository requires the merge check, such as its
	 * organization. An admin of the repository cannot switch such a rule off.
	 */
	isRuleFromAbove(): Promise<boolean>;
};
/** What the Git host reported when somebody added the label. */
export type Given = { head: string; by: string; at: Date };
/** What made the factory look. Without anything, it looks where it has to. */
export type Occasion = {
	pullRequest?: number | undefined;
	given?: Given | undefined;
	/** A commit that it just had when a push or a lost label ended that. */
	before?: string | undefined;
	/** Whether to look for what no event reported. */
	everywhere?: boolean;
};

const states = ["passed", "failed", "waiting", "paused", "withdrawn"] as const;
type State = (typeof states)[number];
/** A clearance, as the evidence of a check keeps it. */
type Clearance = { pullRequest: number; labeling: string; state: State };
type Words = Pick<
	Parameters<ReviewPublisher["check"]>[0],
	"conclusion" | "title" | "summary"
>;
const named = (checks: string[]) => checks.map(code).join(", ");
const evidenceOf = (
	{ pullRequest, labeling, state }: Clearance,
	decidedAt: Date,
) => `clearance-${pullRequest}-${labeling}-${state}-${decidedAt.getTime()}`;
function readEvidence(evidence = ""): Clearance | undefined {
	const [, pullRequest, labeling = "", state] =
		/^clearance-(\d+)-(\d+)-([a-z]+)-\d+$/.exec(evidence) ?? [];
	const known = states.find((one) => one === state);
	return known && { pullRequest: Number(pullRequest), labeling, state: known };
}

const isFor =
	(pullRequest: number, { id }: Labeling) =>
	(clearance: Clearance | undefined) =>
		clearance?.pullRequest === pullRequest && clearance.labeling === id;
const stands = (clearance: Clearance | undefined): clearance is Clearance =>
	clearance !== undefined && clearance.state !== "withdrawn";

const label = `The label \`${clearingLabel}\``;
/** Why a label does not count. People read it on the pull request. */
const objections = {
	isFromFactory: `${label} does nothing here, because this is the factory's work: it opened this pull request or another one with the same commit. Changes by agents always need the factory's reviews.`,
	isElsewhere: `${label} only works on pull requests into the default branch. The factory's merge rule holds back no others.`,
	isByOther: `Only an admin of this repository can let a pull request through with the label \`${clearingLabel}\`, and they have to add it themselves. A label added by an App or a bot does not count, even when it acts for an admin.`,
	isFromAbove: `${label} does not help here. The rule that holds this pull request back comes from outside this repository, for example from its organization, and an admin of this repository cannot change it.`,
	isOutdated: `${label} came off, because it covers only the commit that it was added to, and the pull request has changed since. Look at the latest changes. If they can go in without a factory review, an admin can add the label again.`,
	isUnclear: `${label} came off, because GitHub did not tell the factory which commit it was added to. An admin can add it once more. If it comes off again, for example because this pull request comes from a fork of a public repository, turn the factory's merge rule off to merge it, and then on again.`,
};

/** GitHub may take this long to say which commit got a label. */
const patience = 3_600_000;
/** How far the hourly look goes back, in case one or two of them failed. */
const memory = 3 * 3_600_000;

/**
 * Lets an admin clear a pull request that the factory did not open. The label
 * only asks for it. The clearance itself is a check of the review App on the
 * exact commit that got the label, and no other record of it is needed.
 */
export function clearanceSteps({
	config,
	factory,
	proposals,
	pulls,
	reviews,
}: {
	config: ProjectConfig;
	factory: ReturnType<typeof ticketOrchestrator>;
	proposals: Proposals;
	pulls: {
		read(
			pullRequest: number,
		): Promise<{ head: string; mergeCommit?: string | undefined }>;
		commentOnce(pullRequest: number, key: string, text: string): Promise<void>;
	};
	reviews: ReviewPublisher | undefined;
}) {
	// Without a review App, no rule waits for its check.
	if (!reviews) return { refresh: async () => undefined };

	/** What was shown on a commit, oldest first, with gaps for other decisions. */
	const shownOn = async (head: string) =>
		(await reviews.evidence(head, mergeDecision)).map(readEvidence);
	const show = (
		head: string,
		clearance: Clearance,
		decidedAt: Date,
		words: Words,
	) =>
		reviews.check({
			head,
			name: mergeDecision,
			evidence: evidenceOf(clearance, decidedAt),
			decidedAt: decidedAt.toISOString(),
			...words,
		});
	const withdraw = (head: string, clearance: Clearance) =>
		show(head, { ...clearance, state: "withdrawn" }, new Date(), {
			conclusion: "failure",
			title: "No longer let through",
			summary: `${label} was taken off, or it no longer counts for this commit. If the factory took it off, a comment on the pull request says why.`,
		});

	/** What keeps a label from counting. `early` means that it may still count. */
	const objectionTo = async (
		pull: Proposal,
		labeling: Labeling,
		shown: (Clearance | undefined)[],
		given: Given | undefined,
	): Promise<keyof typeof objections | "early" | undefined> => {
		const { number, head, isFromFactory, isIntoDefault } = pull;
		const { by, at, isByAdmin, isReopened } = labeling;
		// It may have decided on this commit, or made it, for a pull request that is
		// closed now and can be opened again.
		if (
			isFromFactory ||
			shown.includes(undefined) ||
			(await proposals.isByAgent(head))
		)
			return "isFromFactory";
		if (!isIntoDefault) return "isElsewhere";
		if (!isByAdmin) return "isByOther";
		if (await proposals.isRuleFromAbove()) return "isFromAbove";
		// While it is closed, its page does not show what is pushed.
		if (isReopened) return "isOutdated";
		const known = shown.findLast(isFor(number, labeling));
		if (known) return stands(known) ? undefined : "isOutdated";
		// The history of a label does not name a commit. The log of the branch shows
		// which one it had then. Both only know the second.
		const since = await proposals.headSince(pull);
		if (since) return since < at ? undefined : "isOutdated";
		// Without the log, GitHub's report at that moment says so, if it arrives. The
		// commit may already be a newer one by then.
		const pushed = await reviews.pushedAt(head);
		if (at.getTime() <= pushed)
			return Number.isFinite(pushed) ? "isOutdated" : "isUnclear";
		if (given?.head === head && given.by === by && given.at >= at)
			return undefined;
		return Date.now() - at.getTime() < patience ? "early" : "isUnclear";
	};

	/** What a clearance comes to now. The project's own checks still count. */
	const judge = async (
		head: string,
		by: string,
		isNew: boolean,
	): Promise<Words & { state: State }> => {
		const { allowMerge, state, failed, incomplete, skipped } = judgeChecks(
			config,
			await reviews.checks(head, { isNew }),
		);
		const decided = `${by}, an admin of this repository, let this commit through with the label \`${clearingLabel}\`. The factory did not review it.`;
		if (state === "failed")
			return {
				state: "failed",
				conclusion: "failure",
				title: "A check of the project failed",
				summary: `${decided} The project's own checks still have to pass, and this failed: ${named(failed.map(({ name }) => name))}. Correct it in a new commit, which needs the label again. If the check failed by accident, run it again.`,
			};
		const isHeldBack = await reviews.isHeldBack(head);
		if (!allowMerge || isHeldBack)
			return {
				state: "waiting",
				conclusion: "action_required",
				title: "Waiting for the project's checks",
				summary: `${decided} It can be merged once the project's own checks have passed.${incomplete.length ? ` There is no result of ${named(incomplete)} yet.` : ""}${isHeldBack ? " GitHub waits for somebody to approve the workflows of this pull request first." : ""} The factory looks again within an hour, or at once when somebody comments on the pull request.`,
			};
		if (await factory.mergesPaused())
			return {
				state: "paused",
				conclusion: "action_required",
				title: "Merges are paused",
				summary: `${decided} But earlier merged work is broken. An open issue of the factory says why, and how to resume merges. If this pull request is the repair, resume them first.`,
			};
		return {
			state: "passed",
			conclusion: "success",
			title: `${by} let this through without a factory review`,
			summary: `${decided} ${state === "none" ? "The project ran no checks on it." : "The project's own checks passed."}${skipped.length ? ` These required checks were skipped: ${named(skipped)}.` : ""} A new commit needs the label again.`,
		};
	};

	/**
	 * Whether a pull request still has this commit and the label. It asks again,
	 * because a list from the start of a run can be older than a clearance.
	 */
	const isLabeled = async (pullRequest: number, head: string) =>
		(await proposals.open()).some(
			(pull) =>
				pull.number === pullRequest && pull.head === head && pull.isLabeled,
		);
	/**
	 * Takes back what a commit still shows for a pull request that has moved on,
	 * was closed or lost its label.
	 */
	async function release(head: string) {
		const latest = (await shownOn(head)).at(-1);
		if (stands(latest) && !(await isLabeled(latest.pullRequest, head)))
			await withdraw(head, latest);
	}

	/** Brings one open pull request up to date. */
	const look = async (
		pull: Proposal,
		given: Given | undefined,
	): Promise<{ note?: string; isChanged?: boolean }> => {
		const { number, head } = pull;
		const started = new Date();
		const shown = await shownOn(head);
		const latest = shown.at(-1);
		const isOwn = stands(latest) && latest.pullRequest === number;
		const labeling =
			pull.isLabeled || isOwn ? await proposals.labeling(number) : undefined;
		const objection =
			labeling && (await objectionTo(pull, labeling, shown, given));
		const isLost =
			stands(latest) &&
			(isOwn
				? latest.labeling !== labeling?.id || objection !== undefined
				: pull.isFromFactory || !(await isLabeled(latest.pullRequest, head)));
		if (isLost) await withdraw(head, latest);

		if (!labeling)
			return isLost ? { note: `#${number} is no longer let through` } : {};
		if (objection === "early")
			return {
				note: `GitHub does not say yet which commit of #${number} got the label`,
			};
		if (objection) {
			await pulls.commentOnce(
				number,
				`clearance-${labeling.id}`,
				objections[objection],
			);
			// Without any check, GitHub may not know when this commit came. Then the
			// next label would not count either.
			if (
				objection === "isUnclear" &&
				(await reviews.pushedAt(head)) === Number.POSITIVE_INFINITY
			)
				await withdraw(head, {
					pullRequest: number,
					labeling: labeling.id,
					state: "waiting",
				});
			await proposals.removeLabel(number);
			return { note: `The label on #${number} does not count: ${objection}` };
		}

		const { id, by } = labeling;
		const isKnown = shown.some(isFor(number, labeling));
		const { state, ...words } = await judge(head, by, !isKnown);
		if (isKnown && !isLost && latest?.state === state) return {};
		await show(
			head,
			{ pullRequest: number, labeling: id, state },
			// Nothing is older than what it replaces.
			isLost ? new Date() : started,
			words,
		);
		return { note: `#${number}: ${words.title}`, isChanged: true };
	};

	/**
	 * Brings clearances up to date. A problem with one does not stop the rest.
	 * Answers what changed, if anything did.
	 */
	async function refresh({
		pullRequest,
		given,
		before,
		everywhere = false,
	}: Occasion = {}): Promise<string | undefined> {
		const notes: string[] = [];
		const problems: string[] = [];
		const attempt = async (
			about: number | string,
			action: () => Promise<void>,
		) => {
			try {
				await action();
			} catch (error) {
				unlessHeldBack(error);
				const name = typeof about === "number" ? `#${about}` : about;
				problems.push(`${name}: ${messageOf(error)}`);
			}
		};

		// First of all, because nobody looks at a commit again that was replaced.
		if (pullRequest !== undefined && before !== undefined)
			await attempt(pullRequest, () => release(before));
		const open = await proposals.open();
		const changed: Proposal[] = [];
		for (const pull of open) {
			const isMeant = pull.number === pullRequest;
			if (!everywhere && !isMeant && !pull.isLabeled) continue;
			await attempt(pull.number, async () => {
				const { note, isChanged } = await look(
					pull,
					isMeant ? given : undefined,
				);
				if (note !== undefined) notes.push(note);
				if (isChanged) changed.push(pull);
			});
		}
		const releaseUnmerged = async (number: number) => {
			const { head, mergeCommit } = await pulls.read(number);
			if (!mergeCommit) await release(head);
		};
		if (
			pullRequest !== undefined &&
			!open.some(({ number }) => number === pullRequest)
		)
			await attempt(pullRequest, () => releaseUnmerged(pullRequest));

		// GitHub may not have reported that a commit was replaced, or that its pull
		// request was closed. In public repositories it never does.
		if (everywhere)
			await attempt("Earlier commits", async () => {
				for (const head of await proposals.leftSince(
					new Date(Date.now() - memory),
				))
					await attempt(head, async () => {
						const latest = (await shownOn(head)).at(-1);
						if (!stands(latest)) return;
						const { mergeCommit } = await pulls.read(latest.pullRequest);
						if (!mergeCommit) await release(head);
					});
			});

		// While this ran, somebody may have pushed, taken the label off or closed
		// it, or merges were paused. Their own runs saw nothing to take back yet.
		if (changed.length) {
			const now = await proposals.open();
			for (const { number, head } of changed)
				await attempt(number, async () => {
					const pull = now.find((other) => other.number === number);
					if (pull?.head === head)
						await look(pull, number === pullRequest ? given : undefined);
					else if (pull) await release(head);
					else await releaseUnmerged(number);
				});
		}
		if (problems.length)
			throw Error(
				`Not every clearance is up to date. Run this job again: ${problems.join("; ")}`,
			);
		return notes.join("\n") || undefined;
	}
	return { refresh };
}
