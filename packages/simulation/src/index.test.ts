import { expect, it } from "vitest";
import { parseProjectConfig } from "../../config/src/index.js";
import { resolveProjectTeam } from "../../registry/src/index.js";
import {
	type Scenario,
	type SimulationInput,
	simulate,
	type TicketInput,
} from "./index.js";

const ticket = (over: Partial<TicketInput> = {}): TicketInput => ({
	number: 7,
	title: "Show the empty state",
	body: "Change `src/list.tsx`.\n\nAcceptance criteria\n- [ ] An empty list says so",
	author: "reporter",
	authorizedBy: "owner",
	...over,
});
const run = (
	scenario: Partial<Scenario> = {},
	yaml = "autonomyLevel: 3",
	over: Partial<TicketInput> = {},
	rest: Partial<SimulationInput> = {},
) => {
	const config = parseProjectConfig(yaml);
	return simulate({
		config,
		team: resolveProjectTeam(process.cwd(), "/nonexistent", config),
		checks: ["npm run test"],
		ticket: ticket(over),
		scenario,
		...rest,
	});
};
const states = (report: Awaited<ReturnType<typeof run>>) =>
	report.transitions.map((step) => step.to);

it("projects the whole path of a ticket without doing any of it", async () => {
	const report = await run();
	expect(report).toMatchObject({
		assessment: "rules",
		routing: { kind: "assigned", lead: "react", complexity: "medium" },
		reviewers: ["reviewer", "nextjs"],
		checks: ["npm run test"],
		humanActions: ["Merge the pull request"],
		outcome: "completed",
	});
	expect(states(report)).toEqual([
		"ready-for-agent",
		"in-progress",
		"in-review",
		"ready-to-merge",
		"verifying",
		"completed",
	]);
	expect(await run()).toEqual(report);
});

it("shows what a run may use under the project's budgets", async () => {
	const report = await run(
		{},
		"{autonomyLevel: 3, budgets: {maxCostPerTicket: 4, maxRuntimeSeconds: 60}}",
	);
	expect(report.runLimits).toEqual({ aiCost: 4, runtimeSeconds: 60 });
});

it("includes the human approval a protected change needs", async () => {
	const body = ticket().body.replace("list.tsx", "auth/session.ts");
	const report = await run({}, undefined, { body });
	expect(report.routing).toMatchObject({ risk: "critical" });
	expect(report.reviewers).toContain("security");
	expect(report.humanActions).toEqual([
		"Approve the change",
		"Merge the pull request",
	]);
	expect(states(report)).toContain("needs-approval");
});

it("replays rework and stops when attempts run out", async () => {
	const once = await run({ reviews: ["changes-requested"] });
	expect(states(once)).toEqual([
		"ready-for-agent",
		"in-progress",
		"in-review",
		"needs-rework",
		"in-progress",
		"in-review",
		"ready-to-merge",
		"verifying",
		"completed",
	]);
	expect(once.usage).toMatchObject({ attempts: 1 });
	const stuck = await run({
		runs: ["rejected"],
		reviews: ["changes-requested", "changes-requested"],
	});
	expect(stuck).toMatchObject({
		outcome: "ready-for-human",
		usage: { attempts: 3 },
		humanActions: ["Take over: attempts-exhausted"],
	});
});

it("does not count an outage as an attempt", async () => {
	const report = await run({
		runs: ["infrastructure-failure", "infrastructure-failure"],
	});
	expect(report.usage).toMatchObject({
		attempts: 0,
		infrastructureFailures: 2,
	});
	expect(report.outcome).toBe("completed");
});

it("projects a failed verification", async () => {
	expect(await run({ verification: "failed" })).toMatchObject({
		outcome: "ready-for-human",
		humanActions: ["Merge the pull request", "Take over: verification-failed"],
	});
});

it.each([
	["nobody authorized", {}, { authorizedBy: undefined }, "needs-triage"],
	["is blocked", {}, { blockedBy: [3] }, "blocked"],
	["is unclear", {}, { body: "Make it nicer" }, "needs-info"],
])("stops at a ticket that %s", async (_case, scenario, over, outcome) => {
	const report = await run(scenario, undefined, over as Partial<TicketInput>);
	expect(report.outcome).toBe(outcome);
	expect(report.stoppedBecause).toBeTruthy();
	expect(states(report)).not.toContain("in-progress");
});

it("says when the autonomy level leaves the work to people", async () => {
	expect(await run({}, "autonomyLevel: 1")).toMatchObject({
		outcome: "ready-for-agent",
		stoppedBecause: "Autonomy level 1 does not implement tickets",
	});
	expect((await run({}, "autonomyLevel: 2")).humanActions).toEqual([
		"Review the pull request",
		"Merge the pull request",
	]);
});

it("uses a supplied assessment and still applies the rules to it", async () => {
	const estimate = {
		files: ["src/list.tsx"],
		linesChanged: 5,
		reach: "local",
		tests: "unit",
		expertise: ["react"],
		risk: "low",
	};
	expect(
		await run(
			{},
			undefined,
			{},
			{
				assessment: { kind: "supplied", value: { estimate } },
			},
		),
	).toMatchObject({
		assessment: "supplied",
		routing: { complexity: "trivial" },
		reviewers: ["reviewer"],
	});
	expect(
		await run(
			{},
			undefined,
			{},
			{
				assessment: { kind: "supplied", value: { estimate: "huge" } },
			},
		),
	).toMatchObject({ assessment: "rules" });
});

it("asks a live provider only with authorization for this very ticket", async () => {
	let calls = 0;
	const live = (authorization?: { ticket: number; authorizedBy: string }) =>
		run(
			{},
			undefined,
			{},
			{
				assessment: {
					kind: "live",
					...(authorization && { authorization }),
					assess: async () => {
						calls++;
						return undefined;
					},
				},
			},
		);
	const refusal = "A live assessment of ticket 7 needs explicit authorization";
	await expect(live()).rejects.toThrow(refusal);
	await expect(live({ ticket: 8, authorizedBy: "owner" })).rejects.toThrow(
		refusal,
	);
	await expect(live({ ticket: 7, authorizedBy: " " })).rejects.toThrow(refusal);
	expect(calls).toBe(0);
	await expect(
		live({ ticket: 7, authorizedBy: "owner" }),
	).resolves.toMatchObject({ assessment: "rules" });
	expect(calls).toBe(1);
});

it.each([
	[{ number: "7" }, "Invalid ticket"],
	[{ extra: true }, "Invalid ticket"],
])("rejects a malformed ticket %j", async (over, message) => {
	await expect(run({}, undefined, over as never)).rejects.toThrow(message);
});

it("rejects a malformed scenario", async () => {
	await expect(run({ runs: ["maybe"] } as never)).rejects.toThrow(
		"Invalid scenario",
	);
});
