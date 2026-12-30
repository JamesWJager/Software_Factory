import type { Candidate } from "./index.js";

/**
 * Chooses reviewers for the expertise a change needs. The agents who did the
 * work never review it. Expertise nobody else on the team has is reported, so
 * that a gap reaches a human instead of passing unnoticed.
 */
export function coverReview(
	team: Candidate[],
	workers: string[],
	needed: string[],
): { reviewers: string[]; uncovered: string[] } {
	const available = team.filter(
		(agent) => agent.tasks.includes("review") && !workers.includes(agent.id),
	);
	const reviewers = new Set<string>();
	const uncovered: string[] = [];
	for (const capability of new Set(needed)) {
		const able = available.filter((a) => a.capabilities.includes(capability));
		// An agent named after the expertise is its owner on the team.
		const chosen = able.find((agent) => agent.id === capability) ?? able[0];
		if (chosen) reviewers.add(chosen.id);
		else uncovered.push(capability);
	}
	return { reviewers: [...reviewers], uncovered };
}
