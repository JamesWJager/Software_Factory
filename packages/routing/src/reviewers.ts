import type { ProjectConfig } from "../../config/src/index.js";
import {
	type Complexity,
	expertiseFor,
	isCritical,
	isSpecialized,
	sizeOf,
	sizes,
} from "./change.js";
import type { Candidate } from "./index.js";

/** Expertise that a review needs, and why. */
export type ReviewNeed = { capability: string; reason: string };
export type ReviewPlan = {
	/** Each agent once, with everything it was chosen for. */
	reviewers: { agent: string; reasons: string[] }[];
	/** What no agent who is free to review knows about. */
	uncovered: ReviewNeed[];
	/** Whether somebody who did not do the work gives it a general review. */
	independent: boolean;
};

const general = "reviewer";
const everyChange = "reviews every change";
/** Kinds of work after which somebody has to look at how the parts fit. */
const severalAreas = 3;

/** The one place that says which expertise a change needs in its reviews. */
export function reviewNeeds(change: {
	complexity: Complexity;
	critical: boolean;
	expertise: string[];
	/** What the agents who did the work know about. */
	known: string[];
	/** Whether code changed without any test. */
	untested?: boolean;
}): ReviewNeed[] {
	const { complexity, critical, known } = change;
	const areas = [...new Set(change.expertise)];
	const isMediumOrLarger = sizes.indexOf(complexity) >= sizes.indexOf("medium");
	const needs: ReviewNeed[] = [{ capability: general, reason: everyChange }];
	const need = (capability: string, reason: string) =>
		needs.push({ capability, reason });
	if (critical)
		need("security", "the change can expose data, lose it or stop a release");
	for (const area of areas)
		if (isMediumOrLarger) need(area, `a ${complexity} change to ${area} files`);
		// While a change is small, the general review is enough for plain code.
		else if (!known.includes(area) && isSpecialized(area))
			need(
				area,
				`${area} files changed, which the author does not specialize in`,
			);
	if (complexity === "large" || areas.length >= severalAreas)
		need("architect", "the change is large or touches several areas");
	if (isMediumOrLarger && change.untested)
		need("qa", "code changed without any test");
	return needs;
}

/**
 * Chooses reviewers for the expertise a change needs. The agents who did the
 * work never review it. Expertise nobody else on the team has is reported, so
 * that a gap reaches a human instead of passing unnoticed.
 */
export function coverReview(
	team: Candidate[],
	workers: string[],
	needs: ReviewNeed[],
	/** Agents that review every change of the project. */
	required: string[],
): ReviewPlan {
	const available = team.filter(
		(agent) => agent.tasks.includes("review") && !workers.includes(agent.id),
	);
	const chosen = new Map<string, Set<string>>();
	const choose = (agent: string, reason: string) =>
		chosen.set(agent, (chosen.get(agent) ?? new Set()).add(reason));
	const uncovered = new Map<string, ReviewNeed>();
	const cover = ({ capability, reason }: ReviewNeed) => {
		const able = available.filter((a) => a.capabilities.includes(capability));
		const agent =
			// An agent named after the expertise is its owner on the team.
			able.find(({ id }) => id === capability) ??
			// Somebody who reviews anyway saves a review.
			able.find(({ id }) => chosen.has(id)) ??
			able[0];
		if (agent) choose(agent.id, reason);
		else if (!uncovered.has(capability))
			uncovered.set(capability, { capability, reason });
	};
	for (const agent of required)
		if (available.some(({ id }) => id === agent)) choose(agent, everyChange);
		// Whoever may not review their own work still leaves a gap to fill.
		else
			for (const capability of team.find(({ id }) => id === agent)
				?.capabilities ?? [agent])
				cover({ capability, reason: everyChange });
	for (const need of needs) cover(need);
	return {
		reviewers: [...chosen].map(([agent, reasons]) => ({
			agent,
			reasons: [...reasons],
		})),
		uncovered: [...uncovered.values()],
		independent: !uncovered.has(general),
	};
}

/**
 * Chooses who settles a dispute: somebody who neither worked on the change nor
 * reviewed it. Whoever knows about the disputed files comes first, then whoever
 * looks at how the parts fit. Nobody when everyone is involved.
 */
export function selectAdjudicator(options: {
	team: Candidate[];
	/** Agents that worked on the change or reviewed it. */
	involved: string[];
	/** The files that the dispute is about. */
	paths: string[];
}): string | undefined {
	const { team, involved, paths } = options;
	const free = team.filter(
		({ id, tasks }) => tasks.includes("review") && !involved.includes(id),
	);
	const able = [...paths.flatMap(expertiseFor), "architect"].flatMap((area) => [
		// An agent named after the expertise is its owner on the team.
		...free.filter(({ id }) => id === area),
		...free.filter(({ capabilities }) => capabilities.includes(area)),
	]);
	return (able[0] ?? free[0])?.id;
}

export type ChangeOverview = {
	/** Every changed path, with both names of a renamed file. */
	paths: string[];
	/** The files that are still there. */
	kept: string[];
	/** Files whose lines nobody counted. */
	uncounted: string[];
	files: number;
	lines: number;
	/** Whether the lists contain everything. */
	complete: boolean;
};

const isCode = (path: string) =>
	expertiseFor(path).some((area) => area !== "css");
const isTest = (path: string) =>
	isCode(path) &&
	/(^|\/)(tests?|__tests__|specs?|e2e)\/|(^|\/)test_[^/]+$|[._-](test|spec)\.[a-z]+$/i.test(
		path,
	);

/** Who has to review a change, going by what it really contains. */
export function selectReviewers(options: {
	config: ProjectConfig;
	team: Candidate[];
	/** Agents that review every change of the project. */
	required: string[];
	/** Agents that worked on it. */
	workers: string[];
	change: ChangeOverview;
}): ReviewPlan {
	const { config, team, required, workers } = options;
	const { paths, kept, uncounted, files, lines, complete } = options.change;
	const isMeasured = complete && !uncounted.some(isCode);
	return coverReview(
		team,
		workers,
		reviewNeeds({
			// What nobody listed or counted can be anything.
			complexity: isMeasured ? sizeOf(config, files, lines) : "large",
			critical: !complete || paths.some(isCritical),
			expertise: paths.flatMap(expertiseFor),
			known: team
				.filter(({ id }) => workers.includes(id))
				.flatMap(({ capabilities }) => capabilities),
			untested: kept.some(isCode) && !kept.some(isTest),
		}),
		required,
	);
}
