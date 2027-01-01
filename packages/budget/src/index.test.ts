import { expect, it } from "vitest";
import { parseProjectConfig } from "../../config/src/index.js";
import {
	admitRun,
	costOfTicket,
	type DenialReason,
	emptyLedger,
	explainLimit,
	type Ledger,
	type RunRequest,
	rejectAttempt,
	settleRun,
	ticketUsage,
} from "./index.js";

const config = (budgets = "") =>
	parseProjectConfig(`budgets: {${budgets}}\nautonomyLevel: 3`);
const now = "2027-03-10T12:00:00Z";
const request = (over: Partial<RunRequest> = {}): RunRequest => ({
	runId: "run-1",
	ticket: 7,
	role: "implementer",
	at: now,
	...over,
});
function start(
	ledger: Ledger,
	budgets: string,
	over: Partial<RunRequest> = {},
) {
	const admission = admitRun(config(budgets), ledger, request(over));
	if (!admission.admitted) throw Error(admission.reasons.join());
	return admission.ledger;
}
const usage = (over = {}) => ({
	tokens: 0,
	requests: 0,
	aiCost: 0,
	infrastructureCost: 0,
	generatedTickets: 0,
	...over,
});
function finished(
	budgets: string,
	runs: {
		over?: Partial<RunRequest>;
		outcome?: "succeeded" | "rejected" | "infrastructure-failure";
		used?: object;
	}[],
) {
	return runs.reduce((ledger, { over, outcome = "succeeded", used }, i) => {
		const runId = over?.runId ?? `run-${i}`;
		return settleRun(start(ledger, budgets, { ...over, runId }), {
			runId,
			outcome,
			usage: usage(used),
		});
	}, emptyLedger);
}

it("admits a run without inventing caps the project did not configure", () => {
	const admission = admitRun(config(), emptyLedger, request());
	expect(admission).toMatchObject({ admitted: true, limits: {} });
	expect(admission.ledger.runs).toHaveLength(1);
});

it.each([
	["implementer", "maxConcurrentImplementers", "concurrent-implementers"],
	["reviewer", "maxConcurrentReviewers", "concurrent-reviewers"],
] as const)("holds a second %s while the only slot is taken", (role, cap, reason) => {
	const ledger = start(emptyLedger, `${cap}: 1`, { role });
	const next = request({ runId: "run-2", ticket: 8, role });
	expect(admitRun(config(`${cap}: 1`), ledger, next)).toEqual({
		admitted: false,
		reasons: [reason],
		spent: [],
		ledger,
	});
	const settled = settleRun(ledger, {
		runId: "run-1",
		outcome: "succeeded",
		usage: usage(),
	});
	expect(admitRun(config(`${cap}: 1`), settled, next).admitted).toBe(true);
});

it("counts implementers and reviewers in separate slots", () => {
	const caps = "maxConcurrentImplementers: 1, maxConcurrentReviewers: 1";
	const ledger = start(emptyLedger, caps);
	expect(
		admitRun(config(caps), ledger, request({ runId: "r", role: "reviewer" }))
			.admitted,
	).toBe(true);
});

it("admits a repeated start of the same run without counting it twice", () => {
	const caps = "maxConcurrentImplementers: 1, maxTokensPerTicket: 100";
	const first = admitRun(config(caps), emptyLedger, request());
	expect(admitRun(config(caps), first.ledger, request())).toEqual(first);
});

it("refuses to restart a finished run or reuse its id for other work", () => {
	const done = finished("", [{ over: { runId: "run-1" } }]);
	expect(admitRun(config(), done, request())).toMatchObject({
		admitted: false,
		reasons: ["run-already-settled"],
	});
	const running = start(emptyLedger, "");
	expect(() => admitRun(config(), running, request({ ticket: 8 }))).toThrow(
		"Run ID reused",
	);
});

it("accounts for a run once when its result is delivered again", () => {
	const settlement = {
		runId: "run-1",
		outcome: "rejected",
		usage: usage({ tokens: 40, aiCost: 1.5 }),
	} as const;
	const once = settleRun(start(emptyLedger, ""), settlement);
	expect(settleRun(once, settlement)).toEqual(once);
	expect(ticketUsage(once, 7)).toMatchObject({
		tokens: 40,
		aiCost: 1.5,
		attempts: 1,
	});
});

it("rejects a conflicting second result and a result for an unknown run", () => {
	const settlement = {
		runId: "run-1",
		outcome: "rejected",
		usage: usage(),
	} as const;
	const once = settleRun(start(emptyLedger, ""), settlement);
	expect(() =>
		settleRun(once, { ...settlement, outcome: "succeeded" }),
	).toThrow("Run already settled differently");
	expect(() => settleRun(emptyLedger, settlement)).toThrow("Unknown run");
});

it("denies implementation after three unsuccessful attempts by default", () => {
	const rejected = { outcome: "rejected" } as const;
	const two = finished("", [rejected, rejected]);
	expect(admitRun(config(), two, request({ runId: "x" })).admitted).toBe(true);
	const three = finished("", [rejected, rejected, rejected]);
	expect(admitRun(config(), three, request({ runId: "x" }))).toMatchObject({
		admitted: false,
		reasons: ["attempts"],
	});
	expect(
		admitRun(config(), three, request({ runId: "x", ticket: 8 })).admitted,
	).toBe(true);
	expect(
		admitRun(config(), three, request({ runId: "x", role: "reviewer" }))
			.admitted,
	).toBe(true);
});

it("counts infrastructure failures apart from unsuccessful attempts", () => {
	const failure = {
		outcome: "infrastructure-failure",
		used: { aiCost: 1 },
	} as const;
	const ledger = finished("", [failure, failure, failure]);
	expect(ticketUsage(ledger, 7)).toMatchObject({
		attempts: 0,
		infrastructureFailures: 3,
		aiCost: 3,
	});
	expect(admitRun(config(), ledger, request({ runId: "x" })).admitted).toBe(
		true,
	);
});

it.each([
	["maxTokensPerTicket: 100", { tokens: 100 }, "ticket-tokens"],
	["maxRequestsPerTicket: 5", { requests: 7 }, "ticket-requests"],
	["maxCostPerTicket: 2.5", { aiCost: 2.5 }, "ticket-cost"],
	["maxMonthlyAiCost: 10", { aiCost: 10 }, "monthly-ai-cost"],
	[
		"maxMonthlyInfrastructureCost: 3",
		{ infrastructureCost: 4 },
		"monthly-infrastructure-cost",
	],
	["maxWeeklyAiCost: 10", { aiCost: 10 }, "weekly-ai-cost"],
])("denies new work once %s is used up", (budgets, used, reason) => {
	const ledger = finished(budgets, [{ used }]);
	expect(admitRun(config(budgets), ledger, request({ runId: "x" }))).toEqual({
		admitted: false,
		reasons: [reason],
		spent: [reason],
		ledger,
	});
});

it("applies ticket limits per ticket and monthly limits across tickets and months", () => {
	const budgets = "maxCostPerTicket: 5, maxMonthlyAiCost: 8";
	const ledger = finished(budgets, [
		{ used: { aiCost: 5 } },
		{ over: { ticket: 8 }, used: { aiCost: 3 } },
	]);
	const next = (over: Partial<RunRequest>) =>
		admitRun(config(budgets), ledger, request({ runId: "x", ...over }));
	expect(next({ ticket: 9 })).toMatchObject({ reasons: ["monthly-ai-cost"] });
	expect(next({})).toMatchObject({
		reasons: ["ticket-cost", "monthly-ai-cost"],
	});
	expect(next({ ticket: 8, at: "2027-04-01T00:00:00Z" }).admitted).toBe(true);
});

it.each([
	// March 10, 2027 is a Wednesday.
	["", "2027-03-08T00:00:00Z", "2027-03-14T23:59:59.999Z"],
	[
		", weekStartsOn: wednesday",
		"2027-03-10T00:00:00Z",
		"2027-03-16T23:59:59.999Z",
	],
	[
		", weekStartsOn: thursday",
		"2027-03-04T00:00:00Z",
		"2027-03-10T23:59:59.999Z",
	],
	[", weekStartsOn: sunday", "2027-03-07T00:00:00Z", "2027-03-13T23:59:59Z"],
])("counts a week%s from %s to %s", (startsOn, first, last) => {
	const budgets = `maxWeeklyAiCost: 8${startsOn}`;
	const ledger = finished(budgets, [{ used: { aiCost: 8 } }]);
	const isAdmitted = (at: number) =>
		admitRun(
			config(budgets),
			ledger,
			request({ runId: "x", ticket: 9, at: new Date(at).toISOString() }),
		).admitted;
	expect(isAdmitted(Date.parse(first))).toBe(false);
	expect(isAdmitted(Date.parse(last))).toBe(false);
	expect(isAdmitted(Date.parse(first) - 1)).toBe(true);
	expect(isAdmitted(Date.parse(last) + 1000)).toBe(true);
});

it("counts a week that two months share as one", () => {
	const budgets = "maxWeeklyAiCost: 8, maxMonthlyAiCost: 20";
	const ledger = finished(budgets, [
		{ over: { at: "2027-03-31T12:00:00Z" }, used: { aiCost: 8 } },
	]);
	const next = (at: string) =>
		admitRun(config(budgets), ledger, request({ runId: "x", at }));
	expect(next("2027-04-01T12:00:00Z")).toMatchObject({
		reasons: ["weekly-ai-cost"],
	});
	expect(next("2027-04-05T00:00:00Z")).toMatchObject({
		limits: { aiCost: 8 },
	});
});

it.each([
	["maxCostPerTicket: 2, maxWeeklyAiCost: 5, maxMonthlyAiCost: 9", 2],
	["maxCostPerTicket: 7, maxWeeklyAiCost: 5, maxMonthlyAiCost: 9", 5],
	["maxCostPerTicket: 7, maxWeeklyAiCost: 5, maxMonthlyAiCost: 3", 3],
])("gives a run what the tightest limit of %s leaves", (budgets, aiCost) => {
	expect(admitRun(config(budgets), emptyLedger, request())).toMatchObject({
		limits: { aiCost },
	});
});

it("limits a run to what its ticket and month have left", () => {
	const budgets =
		"maxRuntimeSeconds: 600, maxTokensPerTicket: 100, maxRequestsPerTicket: 9, maxCostPerTicket: 5, maxMonthlyAiCost: 6";
	const ledger = finished(budgets, [
		{ used: { tokens: 30, requests: 2, aiCost: 1 } },
		{ over: { ticket: 8 }, used: { aiCost: 2.5 } },
	]);
	expect(
		admitRun(config(budgets), ledger, request({ runId: "x" })),
	).toMatchObject({
		admitted: true,
		limits: { runtimeSeconds: 600, tokens: 70, requests: 7, aiCost: 2.5 },
	});
});

it("does not promise the same remaining budget to two active runs", () => {
	const budgets = "maxCostPerTicket: 5, maxMonthlyAiCost: 8";
	const first = start(emptyLedger, budgets);
	const second = admitRun(
		config(budgets),
		first,
		request({ runId: "run-2", ticket: 8 }),
	);
	expect(second).toMatchObject({ admitted: true, limits: { aiCost: 3 } });
	expect(
		admitRun(
			config(budgets),
			second.ledger,
			request({ runId: "run-3", ticket: 9 }),
		),
	).toMatchObject({ admitted: false, reasons: ["monthly-ai-cost"] });
});

it("lets runs share a budget when each asks for part of it", () => {
	const budgets = "maxCostPerTicket: 5";
	const share = { role: "reviewer", atMost: { aiCost: 2 } } as const;
	const first = start(emptyLedger, budgets, share);
	const second = start(first, budgets, { ...share, runId: "run-2" });
	expect(second.runs.map((run) => run.limits)).toEqual([
		{ aiCost: 2 },
		{ aiCost: 2 },
	]);
	expect(
		admitRun(config(budgets), second, request({ ...share, runId: "run-3" })),
	).toMatchObject({ admitted: true, limits: { aiCost: 1 } });
});

it("counts finished work that review later rejects as one unsuccessful attempt", () => {
	const ledger = finished("", [{ over: { runId: "run-1" } }]);
	const once = rejectAttempt(ledger, "run-1");
	expect(ticketUsage(once, 7).attempts).toBe(1);
	expect(rejectAttempt(once, "run-1")).toEqual(once);
	const replayed = settleRun(once, {
		runId: "run-1",
		outcome: "succeeded",
		usage: usage(),
	});
	expect(replayed).toEqual(once);
	const failed = finished("", [
		{ over: { runId: "run-1" }, outcome: "infrastructure-failure" },
	]);
	expect(() => rejectAttempt(failed, "run-1")).toThrow(
		"No completed implementation to reject",
	);
});

it("counts active implementations toward attempts until they finish", () => {
	const two = start(start(emptyLedger, "maxAttempts: 2"), "maxAttempts: 2", {
		runId: "run-2",
	});
	const third = request({ runId: "run-3" });
	expect(admitRun(config("maxAttempts: 2"), two, third)).toMatchObject({
		reasons: ["attempts"],
		spent: [],
	});
	const outage = settleRun(two, {
		runId: "run-2",
		outcome: "infrastructure-failure",
		usage: usage(),
	});
	expect(admitRun(config("maxAttempts: 2"), outage, third).admitted).toBe(true);
});

it("stops only ticket creation once its limit is used up", () => {
	const budgets = "maxGeneratedTickets: 2";
	const ledger = finished(budgets, [{ used: { generatedTickets: 2 } }]);
	expect(
		admitRun(
			config(budgets),
			ledger,
			request({ runId: "x", role: "reviewer" }),
		),
	).toMatchObject({ admitted: true, limits: { generatedTickets: 0 } });
});

it("tells reserved budget, which may be released, from spent budget", () => {
	const budgets = "maxTokensPerTicket: 100";
	const active = start(emptyLedger, budgets);
	expect(
		admitRun(config(budgets), active, request({ runId: "x" })),
	).toMatchObject({ reasons: ["ticket-tokens"], spent: [] });
});

it("charges everything a run was given when its use is unknown", () => {
	const ledger = settleRun(start(emptyLedger, "maxCostPerTicket: 5"), {
		runId: "run-1",
		outcome: "infrastructure-failure",
		usage: "unknown",
	});
	expect(ticketUsage(ledger, 7)).toMatchObject({
		aiCost: 5,
		includesEstimates: true,
	});
});

it("says which limit was reached and how sure the numbers are", () => {
	const budgets = "maxCostPerTicket: 5, maxTokensPerTicket: 1000";
	const explain = (ledger: Ledger, reason: DenialReason) =>
		explainLimit(config(budgets), ledger, request(), reason);
	const reported = finished(budgets, [{ used: { aiCost: 4.5, tokens: 1000 } }]);
	expect(explain(reported, "ticket-tokens")).toBe(
		"This ticket reached its limit of 1,000 tokens (`maxTokensPerTicket`). Its runs reported 1,000 tokens.",
	);
	const crashed = settleRun(
		start(finished(budgets, [{ used: { aiCost: 0.42 } }]), budgets, {
			runId: "crashed",
		}),
		{
			runId: "crashed",
			outcome: "infrastructure-failure",
			usage: "unknown",
		},
	);
	expect(explain(crashed, "ticket-cost")).toBe(
		"This ticket reached its limit of $5.00 (`maxCostPerTicket`). Its runs reported $0.42. Another $4.58 is set aside, because 1 run did not say in time what it used. The real use can be lower.",
	);
});

it("speaks of the whole project when a monthly limit is reached", () => {
	const budgets = "maxMonthlyAiCost: 25";
	const ledger = finished(budgets, [
		{ over: { at: "2027-02-10T12:00:00Z" }, used: { aiCost: 9 } },
		{ over: { ticket: 8 }, used: { aiCost: 25 } },
	]);
	expect(
		explainLimit(config(budgets), ledger, request(), "monthly-ai-cost"),
	).toBe(
		"The project reached its limit of $25.00 for this month (`maxMonthlyAiCost`). Its runs reported $25.00.",
	);
});

it("speaks of the week that the project chose when its limit is reached", () => {
	const budgets = "maxWeeklyAiCost: 25, weekStartsOn: wednesday";
	const ledger = finished(budgets, [
		{ over: { at: "2027-03-09T12:00:00Z" }, used: { aiCost: 9 } },
		{ over: { ticket: 8 }, used: { aiCost: 25 } },
	]);
	expect(
		explainLimit(config(budgets), ledger, request(), "weekly-ai-cost"),
	).toBe(
		"The project reached its limit of $25.00 for this week (`maxWeeklyAiCost`). Its runs reported $25.00.",
	);
});

/** A run of ticket 7 that ended, as Claude Code reports them. */
const ended = (
	ledger: Ledger,
	budgets: string,
	runId: string,
	cost: number | "unknown",
	isEstimated = true,
) =>
	settleRun(start(ledger, budgets, { runId, role: "reviewer" }), {
		runId,
		outcome: "succeeded",
		usage: cost === "unknown" ? cost : usage({ aiCost: cost }),
		...(isEstimated && { estimated: true }),
	});

it("says what a ticket has cost so far, next to its limit", () => {
	const limit = "maxCostPerTicket: 5";
	const estimate =
		"The costs are estimates, so your bill can differ. With a subscription, there is no bill for them.";
	const say = (ledger: Ledger, budgets = limit) =>
		costOfTicket(config(budgets), ledger, 7);
	const two = ended(ended(emptyLedger, limit, "a", 0.64), limit, "b", 0.85);
	expect(say(two)).toBe(
		`**AI work on ticket 7 has cost about $1.49 so far.** The limit is $5.00.\n\nThis covers every run of an agent that has ended, for writing and for reviewing. ${estimate}`,
	);
	// Another ticket, and a run that is still going on, do not count.
	const other = start(two, limit, { runId: "c", ticket: 8 });
	expect(say(start(other, limit, { runId: "d" }))).toBe(say(two));

	expect(say(two, "")).toContain(
		"about $1.49 so far.** The project sets no limit for one ticket.",
	);
	expect(say(ended(emptyLedger, limit, "a", 0.004))).toContain(
		"has cost less than $0.01 so far.**",
	);
	const billed = ended(emptyLedger, limit, "a", 2, false);
	expect(say(billed)).toContain("has cost $2.00 so far.**");
	expect(say(billed)).not.toContain("estimates");
});

it("tells what runs reported from what nobody knows", () => {
	const limit = "maxCostPerTicket: 5";
	const say = (ledger: Ledger) => costOfTicket(config(limit), ledger, 7);
	const once = ended(emptyLedger, limit, "a", 0.42);
	expect(say(ended(once, limit, "b", "unknown"))).toContain(
		"about $0.42 so far.** The limit is $5.00.\n\nAnother $4.58 is set aside, because 1 run did not say in time what it used. The real use can be lower.",
	);
	const silent = say(ended(emptyLedger, limit, "a", "unknown"));
	expect(silent).toContain(
		"**The factory does not know what AI work on ticket 7 has cost.** The limit is $5.00.\n\n$5.00 is set aside,",
	);
	// Without any limit, there is nothing to set aside.
	const unlimited = ended(
		ended(ended(emptyLedger, "", "a", 1), "", "b", "unknown"),
		"",
		"c",
		"unknown",
	);
	expect(costOfTicket(config(), unlimited, 7)).toContain(
		"about $1.00 so far.** The project sets no limit for one ticket.\n\n2 runs did not say in time what they used, so the real cost can be higher.",
	);
});

it("says nothing about a ticket that has cost nothing", () => {
	expect(costOfTicket(config(), emptyLedger, 7)).toBeUndefined();
	const free = ended(emptyLedger, "", "a", 0);
	expect(costOfTicket(config(), free, 7)).toBeUndefined();
	const running = start(emptyLedger, "");
	expect(costOfTicket(config(), running, 7)).toBeUndefined();
});

it("marks totals that include estimated costs", () => {
	const settle = (estimated?: true) =>
		settleRun(start(emptyLedger, ""), {
			runId: "run-1",
			outcome: "succeeded",
			usage: usage({ aiCost: 1 }),
			...(estimated && { estimated }),
		});
	expect(ticketUsage(settle(), 7).includesEstimates).toBe(false);
	expect(ticketUsage(settle(true), 7).includesEstimates).toBe(true);
});

it("recognizes a replay after the stored ledger changed its key order", () => {
	const settlement = {
		runId: "run-1",
		outcome: "succeeded",
		usage: usage({ tokens: 3 }),
	} as const;
	const once = settleRun(start(emptyLedger, ""), settlement);
	const stored = JSON.parse(JSON.stringify(once), (_key, value) =>
		value && typeof value === "object" && !Array.isArray(value)
			? Object.fromEntries(Object.entries(value).reverse())
			: value,
	);
	expect(settleRun(stored, settlement)).toEqual(once);
});

it("rejects a stored ledger that was tampered with", () => {
	const ledger = finished("", [{ over: { runId: "run-1" } }]);
	const [run] = ledger.runs;
	for (const runs of [
		[{ ...run, limits: { aiCost: -1000 } }],
		[{ ...run, ticket: "7" }],
		[run, run],
	])
		expect(() => admitRun(config(), { runs } as Ledger, request())).toThrow(
			"Invalid ledger",
		);
});

it("does not lose fractions of a cent to rounding", () => {
	const budgets = "maxCostPerTicket: 0.3";
	const ledger = finished(budgets, [
		{ used: { aiCost: 0.1 } },
		{ used: { aiCost: 0.2 } },
	]);
	expect(
		admitRun(config(budgets), ledger, request({ runId: "x" })),
	).toMatchObject({ reasons: ["ticket-cost"] });
});

it.each([
	{ tokens: -1 },
	{ tokens: 1.5 },
	{ aiCost: Number.NaN },
	{ aiCost: Number.POSITIVE_INFINITY },
	{ unexpected: 1 },
])("rejects implausible reported usage %j", (used) => {
	expect(() =>
		settleRun(start(emptyLedger, ""), {
			runId: "run-1",
			outcome: "succeeded",
			usage: usage(used),
		}),
	).toThrow("Invalid run settlement");
});

it("rejects a start time it cannot assign to a month", () => {
	expect(() =>
		admitRun(config(), emptyLedger, request({ at: "yesterday" })),
	).toThrow("Invalid run request");
});
