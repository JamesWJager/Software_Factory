import type { ticketOrchestrator } from "../../claims/src/index.js";
import type { ProjectConfig } from "../../config/src/index.js";
import { clearingLabel } from "../../contracts/src/index.js";
import { judgeChecks } from "./gate.js";
import { messageOf } from "./handoff.js";
import type { ReviewPublisher } from "./review.js";
import { code } from "./texts.js";

/** An open pull request, as far as a clearance depends on it. */
export type Proposal = {
	number: number;
	head: string;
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
};
/** What the Git host says about pull requests that wait for a merge. */
export type Proposals = {
	open(): Promise<Proposal[]>;
	labeling(pullRequest: number): Promise<Labeling | undefined>;
	removeLabel(pullRequest: number): Promise<void>;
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
	/** Whether to look for what no event reported. */
	everywhere?: boolean;
};

const checkName = "merge-eligibility";
type State = "passed" | "failed" | "waiting" | "paused" | "withdrawn";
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
	return pullRequest === undefined
		? undefined
		: { pullRequest: Number(pullRequest), labeling, state: state as State };
}

const stands = (clearance: Clearance | undefined): clearance is Clearance =>
	clearance !== undefined && clearance.state !== "withdrawn";

const label = `The label \`${clearingLabel}\``;
/** Why a label does not count. People read it on the pull request. */
const objections = {
	isFromFactory: `${label} does nothing here, because the factory opened this pull request, or another one with the same commit. Changes by agents always need the factory's reviews.`,
	isElsewhere: `${label} only works on pull requests into the default branch. The factory's merge rule holds back no others.`,
	isByOther: `Only an admin of this repository can let a pull request through with the label \`${clearingLabel}\`, and they have to add it themselves. It does not count when an App or a bot does it, also not for an admin.`,
	isFromAbove: `${label} does not help here. The rule that holds this pull request back comes from outside this repository, for example from its organization, and an admin of this repository cannot change it.`,
	isOutdated: `${label} came off, because it covers only the commit that it was added to. Either there is a newer commit now, or the factory did not learn in time which one it was. Look at the latest changes. If they can go in without a factory review, an admin can add the label again.`,
};

/** The project may take this long to start the run for a label. */
const patience = 3_600_000;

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
		(await reviews.evidence(head, checkName)).map(readEvidence);
	const show = (
		head: string,
		clearance: Clearance,
		decidedAt: Date,
		words: Words,
	) =>
		reviews.check({
			head,
			name: checkName,
			evidence: evidenceOf(clearance, decidedAt),
			decidedAt: decidedAt.toISOString(),
			...words,
		});
	const withdraw = (head: string, clearance: Clearance) =>
		show(head, { ...clearance, state: "withdrawn" }, new Date(), {
			conclusion: "failure",
			title: "No longer let through",
			summary: `${label} was taken off, or it no longer counts. An admin of this repository can add it again.`,
		});

	/** What keeps a label from counting. `early` means that it may still count. */
	const objectionTo = async (
		{ head, isFromFactory, isIntoDefault }: Proposal,
		{ by, at, isByAdmin }: Labeling,
		known: Clearance | undefined,
		given: Given | undefined,
	): Promise<keyof typeof objections | "early" | undefined> => {
		if (isFromFactory) return "isFromFactory";
		if (!isIntoDefault) return "isElsewhere";
		if (!isByAdmin) return "isByOther";
		if (await proposals.isRuleFromAbove()) return "isFromAbove";
		if (known) return stands(known) ? undefined : "isOutdated";
		// GitHub does not record which commit got a label. Only its report at that
		// moment says so, and the commit may already be a newer one by then.
		if (at.getTime() <= (await reviews.pushedAt(head))) return "isOutdated";
		if (given?.head === head && given.by === by && given.at >= at)
			return undefined;
		return Date.now() - at.getTime() < patience ? "early" : "isOutdated";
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

	/** Brings one open pull request up to date. */
	async function look(
		pull: Proposal,
		isHeld: (clearance: Clearance) => boolean,
		given: Given | undefined,
	): Promise<string | undefined> {
		const { number, head } = pull;
		const decidedAt = new Date();
		const shown = await shownOn(head);
		const latest = shown.at(-1);
		const isLost = stands(latest) && (pull.isFromFactory || !isHeld(latest));
		if (isLost) await withdraw(head, latest);
		const labeling = pull.isLabeled
			? await proposals.labeling(number)
			: undefined;
		if (!labeling)
			return isLost ? `#${number} is no longer let through` : undefined;

		const known = shown.findLast(
			(clearance) =>
				clearance?.pullRequest === number && clearance.labeling === labeling.id,
		);
		const objection = await objectionTo(pull, labeling, known, given);
		if (objection === "early")
			return `The run for the label on #${number} is still to come`;
		if (objection) {
			if (!isLost && stands(latest) && latest.pullRequest === number)
				await withdraw(head, latest);
			await pulls.commentOnce(
				number,
				`clearance-${labeling.id}`,
				objections[objection],
			);
			await proposals.removeLabel(number);
			return `The label on #${number} does not count: ${objection}`;
		}

		const { state, ...words } = await judge(head, labeling.by, !known);
		if (known && !isLost && latest?.state === state) return undefined;
		const clearance = { pullRequest: number, labeling: labeling.id, state };
		await show(head, clearance, decidedAt, words);
		// Somebody may have taken it off meanwhile, when there was nothing to see.
		const now = await proposals.labeling(number);
		if (now?.id !== labeling.id) await withdraw(head, clearance);
		return `#${number}: ${words.title}`;
	}

	/**
	 * Brings clearances up to date. A problem with one does not stop the rest.
	 * Answers what changed, if anything did.
	 */
	async function refresh({
		pullRequest,
		given,
		everywhere = false,
	}: Occasion = {}): Promise<string | undefined> {
		const open = await proposals.open();
		const isHeld = (clearance: Clearance) =>
			open.some(
				({ number, isLabeled }) =>
					isLabeled && number === clearance.pullRequest,
			);
		const notes: string[] = [];
		const problems: string[] = [];
		for (const pull of open) {
			const isMeant = pull.number === pullRequest;
			if (!everywhere && !isMeant && !pull.isLabeled && !pull.isFromFactory)
				continue;
			try {
				const note = await look(pull, isHeld, isMeant ? given : undefined);
				if (note !== undefined) notes.push(note);
			} catch (error) {
				problems.push(`#${pull.number}: ${messageOf(error)}`);
			}
		}
		if (
			pullRequest !== undefined &&
			!open.some(({ number }) => number === pullRequest)
		) {
			const { head, mergeCommit } = await pulls.read(pullRequest);
			const latest = mergeCommit ? undefined : (await shownOn(head)).at(-1);
			if (stands(latest) && !isHeld(latest)) await withdraw(head, latest);
		}
		if (problems.length)
			throw Error(`Not every clearance is up to date: ${problems.join("; ")}`);
		return notes.join("\n") || undefined;
	}
	return { refresh };
}
