import { expect, it } from "vitest";
import type { Finding } from "../../execution/src/index.js";
import { outcomeOf, renderAnswer, renderReview } from "./texts.js";

const head = "8d4f2234dd86cc279d717d481111b6482e94f5e6";
const names: Record<string, string> = {
	security: "Security Engineer",
	typescript: "TypeScript Engineer",
};
const nameOf = (agent: string) => names[agent] ?? agent;
const finding = (over: Partial<Finding> = {}): Finding => ({
	severity: "major",
	path: "src/a.ts",
	line: 3,
	problem: "An empty list ends in an error.",
	evidence: "`sum([])` throws.",
	expected: "The sum of nothing is 0.",
	...over,
});
const review = (findings: Finding[], summary = "I read the new code.") =>
	renderReview({ agent: "security", head, summary, findings }, nameOf);

it("says first what came out of a review, and last which commit it is about", () => {
	expect(review([])).toBe(
		`**The Security Engineer agent found nothing to fix.**

I read the new code.

Reviewed at commit ${head}.`,
	);
});

it("lists what has to be fixed before what is optional", () => {
	expect(review([finding({ severity: "minor", line: 9 }), finding()])).toBe(
		`**The Security Engineer agent found 1 problem to fix before merging, and 1 optional improvement.**

I read the new code.

**1. To fix (major)** in \`src/a.ts:3\`

An empty list ends in an error.

**What shows it:** \`sum([])\` throws.

**What should happen:** The sum of nothing is 0.

**2. Optional (minor)** in \`src/a.ts:9\`

An empty list ends in an error.

**What shows it:** \`sum([])\` throws.

**What should happen:** The sum of nothing is 0.

Reviewed at commit ${head}.`,
	);
});

it.each([
	[["critical", "major"], "found 2 problems to fix before merging"],
	[
		["suggestion", "minor"],
		"found nothing that has to be fixed, and 2 optional improvements",
	],
	[
		["major", "minor", "minor"],
		"found 1 problem to fix before merging, and 2 optional improvements",
	],
] as const)("says in words what %j come to", (severities, words) => {
	expect(outcomeOf(severities.map((severity) => ({ severity })))).toBe(words);
});

it("names the commit even when there are too many findings to show", () => {
	const long = "x".repeat(4_000);
	const text = review(
		Array.from({ length: 50 }, () => finding({ evidence: long })),
	);
	expect(text.length).toBeLessThan(51_000);
	expect(text).toMatch(/\d+ more findings are in the factory's records\./);
	expect(text.endsWith(`Reviewed at commit ${head}.`)).toBe(true);
});

it("uses the ID of an agent that left the team", () => {
	expect(
		renderReview(
			{ agent: "billing", head, summary: "Fine.", findings: [] },
			nameOf,
		),
	).toContain("The billing agent found nothing to fix.");
});

it("tells what an author corrected, and why it disagrees with the rest", () => {
	const text = renderAnswer(
		{
			agent: "typescript",
			head,
			correction: {
				title: "Accept an empty list",
				description: "The sum starts at 0 now.",
			},
			disputes: [
				{
					agent: "security",
					severity: "major",
					path: "src/b.ts",
					problem: "Anybody can call it.",
					reason: "Only the server imports it.",
				},
			],
		},
		nameOf,
	);
	expect(text).toBe(
		`**The TypeScript Engineer agent corrected this change:** Accept an empty list

The sum starts at 0 now.

**The TypeScript Engineer agent disagrees with 1 finding.** The reviewers look at it again.

**1.** \`src/b.ts\`, found by the Security Engineer agent

> Anybody can call it.

**Why it disagrees:** Only the server imports it.

This is about commit ${head}.`,
	);
});
