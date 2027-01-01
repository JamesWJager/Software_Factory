import { z } from "zod";
import {
	defaultWeekStart,
	type ProjectConfig,
	weekdays,
} from "../../config/src/index.js";
import { parseInput } from "../../contracts/src/index.js";
import type { Role } from "../../policy/src/index.js";

const count = z.number().int().nonnegative();
const cost = z.number().nonnegative();
const identifier = z.string().trim().min(1);

export const usageSchema = z.strictObject({
	tokens: count,
	requests: count,
	aiCost: cost,
	infrastructureCost: cost,
	generatedTickets: count,
});
export type Usage = z.infer<typeof usageSchema>;
export const nothingUsed: Usage = {
	tokens: 0,
	requests: 0,
	aiCost: 0,
	infrastructureCost: 0,
	generatedTickets: 0,
};

/** Caps for one run. An absent cap means the project configured none. */
export const limitsSchema = usageSchema
	.extend({ runtimeSeconds: count })
	.partial()
	.strict();
export type RunLimits = z.infer<typeof limitsSchema>;

// Release agents start at a level that project configuration cannot select yet.
const runRoles = [
	"planner",
	"implementer",
	"reviewer",
] as const satisfies readonly Role[];

const requestSchema = z.strictObject({
	runId: identifier,
	ticket: z.number().int().positive(),
	role: z.enum(runRoles),
	/** The specialist, for telling runs with the same role apart. */
	agent: z.string().min(1).optional(),
	at: z.iso.datetime(),
	/** When the run can no longer be alive, if whoever starts it knows. */
	until: z.iso.datetime().optional(),
	/** Ask for less than everything left, so that parallel runs can share it. */
	atMost: limitsSchema.optional(),
});
export type RunRequest = z.infer<typeof requestSchema>;

export const settlementSchema = z.strictObject({
	runId: identifier,
	outcome: z.enum(["succeeded", "rejected", "infrastructure-failure"]),
	/** "unknown" charges everything the run was given, as after a crash. */
	usage: z.union([usageSchema, z.literal("unknown")]),
	/** The provider estimated these costs instead of billing them. */
	estimated: z.literal(true).optional(),
});
export type Settlement = z.infer<typeof settlementSchema>;

export const ledgerSchema = z.strictObject({
	runs: z
		.array(
			requestSchema.omit({ atMost: true }).extend({
				limits: limitsSchema,
				settled: settlementSchema
					.omit({ runId: true })
					.extend({
						/** Review rejected this implementation after it completed. */
						reviewRejected: z.literal(true).optional(),
						/** When its result was recorded. */
						at: z.iso.datetime().optional(),
						/** It was given up, and reported what it used afterwards. */
						reportedLate: z.literal(true).optional(),
						/** A human took over since, so this attempt no longer counts. */
						attemptForgiven: z.literal(true).optional(),
					})
					.optional(),
			}),
		)
		.refine(
			(runs) => new Set(runs.map((run) => run.runId)).size === runs.length,
		),
});
export type Ledger = z.infer<typeof ledgerSchema>;
type LedgerRun = Ledger["runs"][number];

export const emptyLedger: Ledger = { runs: [] };

type Meter = keyof Usage;
/** Each configured cap: what it measures, over what, and its denial reason. */
const caps = [
	["maxTokensPerTicket", "tokens", "ticket", "ticket-tokens"],
	["maxRequestsPerTicket", "requests", "ticket", "ticket-requests"],
	["maxCostPerTicket", "aiCost", "ticket", "ticket-cost"],
	["maxWeeklyAiCost", "aiCost", "week", "weekly-ai-cost"],
	["maxMonthlyAiCost", "aiCost", "month", "monthly-ai-cost"],
	[
		"maxMonthlyInfrastructureCost",
		"infrastructureCost",
		"month",
		"monthly-infrastructure-cost",
	],
] as const satisfies [
	keyof ProjectConfig["budgets"],
	Meter,
	"ticket" | "week" | "month",
	string,
][];
const slots = {
	implementer: {
		budget: "maxConcurrentImplementers",
		reason: "concurrent-implementers",
	},
	reviewer: {
		budget: "maxConcurrentReviewers",
		reason: "concurrent-reviewers",
	},
} as const;

/** A week or month in UTC. A run counts toward the one it started in. */
type Period = { name: "week" | "month"; start: Date; end: Date };
function periodAt(
	{ weekStartsOn = defaultWeekStart }: ProjectConfig["budgets"],
	name: Period["name"],
	at: string,
): Period {
	const date = new Date(at);
	/** Midnight on a day that is counted from the start of this month. */
	const midnight = (day: number, monthsLater = 0) =>
		new Date(
			Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + monthsLater, day),
		);
	if (name === "month")
		return { name, start: midnight(1), end: midnight(1, 1) };
	const daysSinceStart =
		(date.getUTCDay() - weekdays.indexOf(weekStartsOn) + 7) % 7;
	const first = date.getUTCDate() - daysSinceStart;
	return { name, start: midnight(first), end: midnight(first + 7) };
}
/** The runs that count toward the same cap as a request. */
function countedWith(
	budgets: ProjectConfig["budgets"],
	scope: (typeof caps)[number][2],
	{ ticket, at }: Pick<RunRequest, "ticket" | "at">,
	runs: LedgerRun[],
) {
	if (scope === "ticket") return runs.filter((run) => run.ticket === ticket);
	const { start, end } = periodAt(budgets, scope, at);
	return runs.filter(
		(run) => start <= new Date(run.at) && new Date(run.at) < end,
	);
}

// Costs are sums of decimal fractions, so drop binary noise below a micro-unit.
const total = (values: number[]) =>
	Math.round(values.reduce((sum, value) => sum + value, 0) * 1e6) / 1e6;

const used = (run: LedgerRun, meter: Meter) => {
	if (!run.settled) return 0;
	const { usage } = run.settled;
	return usage === "unknown" ? (run.limits[meter] ?? 0) : usage[meter];
};
/** An active run may still use all it was given, so it counts in full. */
const reserved = (run: LedgerRun, meter: Meter) =>
	run.settled ? 0 : (run.limits[meter] ?? 0);

/** What runs cost that ended since then, however early they started. */
export const aiCostSince = ({ runs }: Ledger, start: Date): number =>
	total(
		runs
			.filter(({ at, settled }) => new Date(settled?.at ?? at) > start)
			.map((run) => used(run, "aiCost")),
	);

export function ticketUsage(input: Ledger, ticket: number) {
	const { runs } = parseInput(ledgerSchema, input, "ledger");
	return usageOf(runs.filter((run) => run.ticket === ticket));
}

function usageOf(runs: LedgerRun[]) {
	const sum = (meter: Meter) => total(runs.map((run) => used(run, meter)));
	return {
		tokens: sum("tokens"),
		requests: sum("requests"),
		aiCost: sum("aiCost"),
		infrastructureCost: sum("infrastructureCost"),
		generatedTickets: sum("generatedTickets"),
		includesEstimates: runs.some(
			({ settled }) => settled?.estimated || settled?.usage === "unknown",
		),
		/** Unsuccessful implementations. Outages never use up an attempt. */
		attempts: runs.filter(
			({ role, settled }) =>
				role === "implementer" &&
				!settled?.attemptForgiven &&
				(settled?.reviewRejected || settled?.outcome === "rejected"),
		).length,
		infrastructureFailures: runs.filter(
			(run) => run.settled?.outcome === "infrastructure-failure",
		).length,
	};
}

export type DenialReason =
	| "run-already-settled"
	| "attempts"
	| (typeof slots)[keyof typeof slots]["reason"]
	| (typeof caps)[number][3];

export type Admission =
	| { admitted: true; limits: RunLimits; ledger: Ledger }
	| {
			admitted: false;
			reasons: DenialReason[];
			/** The reasons that remain when every active run has ended. */
			spent: DenialReason[];
			ledger: Ledger;
	  };

/**
 * Decides whether the project's budgets allow a run to start, and records it if
 * they do. A run reserves everything its caps have left unless it asks for less.
 * The caller must save the returned ledger with a compare-and-swap: two runs
 * admitted from the same ledger would each count only themselves.
 */
export function admitRun(
	config: ProjectConfig,
	stored: Ledger,
	input: RunRequest,
): Admission {
	const ledger = parseInput(ledgerSchema, stored, "ledger");
	const { atMost = {}, ...request } = parseInput(
		requestSchema,
		input,
		"run request",
	);
	const known = ledger.runs.find((run) => run.runId === request.runId);
	if (known) {
		if (known.ticket !== request.ticket || known.role !== request.role)
			throw Error(`Run ID reused: ${request.runId}`);
		if (!known.settled) return { admitted: true, limits: known.limits, ledger };
		const reasons: DenialReason[] = ["run-already-settled"];
		return { admitted: false, reasons, spent: reasons, ledger };
	}
	const { budgets } = config;
	const denials: { reason: DenialReason; releasable: boolean }[] = [];
	const deny = (reason: DenialReason, releasable: boolean) =>
		denials.push({ reason, releasable });
	const onTicket = ledger.runs.filter((run) => run.ticket === request.ticket);
	const active = (runs: LedgerRun[]) =>
		runs.filter((run) => run.role === request.role && !run.settled).length;

	const slot = request.role === "planner" ? undefined : slots[request.role];
	if (
		slot &&
		active(ledger.runs) >= (budgets[slot.budget] ?? Number.POSITIVE_INFINITY)
	)
		deny(slot.reason, true);
	if (request.role === "implementer") {
		const { attempts } = usageOf(onTicket);
		// Each active implementation could still turn out unsuccessful.
		if (attempts + active(onTicket) >= budgets.maxAttempts)
			deny("attempts", attempts < budgets.maxAttempts);
	}

	const limits: RunLimits = { ...atMost };
	if (budgets.maxRuntimeSeconds !== undefined)
		limits.runtimeSeconds = Math.min(
			budgets.maxRuntimeSeconds,
			limits.runtimeSeconds ?? Number.POSITIVE_INFINITY,
		);
	const remaining = (cap: number, meter: Meter, runs: LedgerRun[]) => {
		const unspent = total([cap, ...runs.map((run) => -used(run, meter))]);
		const held = runs.map((run) => -reserved(run, meter));
		return { unspent, free: Math.max(0, total([unspent, ...held])) };
	};
	for (const [budget, meter, scope, reason] of caps) {
		const cap = budgets[budget];
		if (cap === undefined) continue;
		const { unspent, free } = remaining(
			cap,
			meter,
			countedWith(budgets, scope, request, ledger.runs),
		);
		if (free <= 0) deny(reason, unspent > 0);
		else limits[meter] = Math.min(free, limits[meter] ?? free);
	}
	if (budgets.maxGeneratedTickets !== undefined) {
		// Work on the ticket continues when it may not create more tickets.
		const meter = "generatedTickets";
		const { free } = remaining(budgets.maxGeneratedTickets, meter, onTicket);
		limits[meter] = Math.min(free, limits[meter] ?? free);
	}
	if (denials.length)
		return {
			admitted: false,
			reasons: denials.map((denial) => denial.reason),
			// Active runs hold what the others miss, and may release it.
			spent: denials
				.filter((denial) => !denial.releasable)
				.map((denial) => denial.reason),
			ledger,
		};
	return {
		admitted: true,
		limits,
		ledger: { runs: [...ledger.runs, { ...request, limits }] },
	};
}

const capOf = (reason: DenialReason) =>
	caps.find(([, , , name]) => name === reason);

/** The period whose end lifts a denial, if the limit behind it has one. */
export function periodOfLimit(
	{ budgets }: ProjectConfig,
	reason: DenialReason,
	at: string,
): Period | undefined {
	const scope = capOf(reason)?.[2];
	return scope === undefined || scope === "ticket"
		? undefined
		: periodAt(budgets, scope, at);
}

const amounts: Partial<Record<Meter, (value: number) => string>> = {
	tokens: (value) => `${value.toLocaleString("en-US")} tokens`,
	requests: (value) => `${value.toLocaleString("en-US")} requests`,
};
const dollars = (value: number) => `$${value.toFixed(2)}`;
/** It is charged with all it was given, and nobody knows what it used. */
const isSilent = ({ settled }: LedgerRun) => settled?.usage === "unknown";
const withoutReport = ({ length }: LedgerRun[]) =>
	length === 1
		? "1 run did not say in time what it used"
		: `${length} runs did not say in time what they used`;
const setAside = (amount: string, silent: LedgerRun[]) =>
	`${amount} is set aside, because ${withoutReport(silent)}. The real use can be lower.`;

/**
 * Says to a person which limit stands in the way. What runs reported is kept
 * apart from what is only set aside, because nobody knows what they used.
 */
export function explainLimit(
	{ budgets }: ProjectConfig,
	{ runs }: Ledger,
	request: Pick<RunRequest, "ticket" | "at">,
	reason: DenialReason,
): string {
	if (reason === "attempts")
		return `All ${budgets.maxAttempts} attempts at this ticket came to nothing (\`maxAttempts\`).`;
	const found = capOf(reason);
	if (!found) return `The project allows no more at the moment: ${reason}.`;
	const [budget, meter, scope] = found;
	const amount = amounts[meter] ?? dollars;
	const counted = countedWith(budgets, scope, request, runs);
	const silent = counted.filter((run) => isSilent(run) && used(run, meter) > 0);
	const sum = (some: LedgerRun[]) => total(some.map((run) => used(run, meter)));
	const limit = `limit of ${amount(budgets[budget] ?? 0)}`;
	return [
		scope === "ticket"
			? `This ticket reached its ${limit} (\`${budget}\`).`
			: `The project reached its ${limit} for this ${scope} (\`${budget}\`).`,
		`Its runs reported ${amount(total([sum(counted), -sum(silent)]))}.`,
		...(silent.length
			? [`Another ${setAside(amount(sum(silent)), silent)}`]
			: []),
	].join(" ");
}

/**
 * Says to people what a ticket has cost, if anything. It reads the same on the
 * ticket and on its pull request.
 */
export function costOfTicket(
	{ budgets }: ProjectConfig,
	{ runs }: Ledger,
	ticket: number,
): string | undefined {
	const ended = runs.filter((run) => run.ticket === ticket && run.settled);
	const silent = ended.filter(isSilent);
	const reported = ended.filter((run) => !isSilent(run));
	const sum = (some: LedgerRun[]) =>
		total(some.map((run) => used(run, "aiCost")));
	const cost = sum(reported);
	if (!cost && !silent.length) return undefined;
	const isEstimated = reported.some((run) => run.settled?.estimated);
	const { maxCostPerTicket: limit } = budgets;
	const work = `AI work on ticket ${ticket}`;
	const amount =
		cost < 0.01
			? `less than ${dollars(0.01)}`
			: `${isEstimated ? "about " : ""}${dollars(cost)}`;
	const headline = cost
		? `**${work} has cost ${amount} so far.**`
		: `**The factory does not know what ${work} has cost.**`;
	const besideIt =
		limit === undefined
			? "The project sets no limit for one ticket."
			: `The limit is ${dollars(limit)}.`;
	const held = sum(silent);
	const unknown = held
		? `${cost ? "Another " : ""}${setAside(dollars(held), silent)}`
		: `${withoutReport(silent)}, so the real cost can be higher.`;
	const estimate =
		" The costs are estimates, so your bill can differ. With a subscription, there is no bill for them.";
	return [
		`${headline} ${besideIt}`,
		...(silent.length ? [unknown] : []),
		`This covers every run of an agent that has ended, for writing and for reviewing.${isEstimated ? estimate : ""}`,
	].join("\n\n");
}

const replaceRun = (ledger: Ledger, next: LedgerRun): Ledger => ({
	runs: ledger.runs.map((run) => (run.runId === next.runId ? next : run)),
});

/** Records what a run used. Delivering the same result again changes nothing. */
export function settleRun(
	stored: Ledger,
	input: Settlement,
	at?: string,
): Ledger {
	const ledger = parseInput(ledgerSchema, stored, "ledger");
	const { runId, ...settled } = parseInput(
		settlementSchema,
		input,
		"run settlement",
	);
	const run = ledger.runs.find((r) => r.runId === runId);
	if (!run) throw Error(`Unknown run: ${runId}`);
	if (!run.settled)
		return replaceRun(ledger, {
			...run,
			settled: { ...settled, ...(at !== undefined && { at }) },
		});
	const {
		reviewRejected: _,
		attemptForgiven: __,
		reportedLate: ___,
		at: ____,
		...first
	} = run.settled;
	// Both sides were parsed, so their keys are in the same order.
	if (JSON.stringify(first) !== JSON.stringify(settled))
		throw Error(`Run already settled differently: ${runId}`);
	return ledger;
}

/**
 * Notes that a run reported after it was given up, once. It stays charged with
 * everything it was given.
 */
export function noteLateReport(
	stored: Ledger,
	{ runId, usage }: Pick<Settlement, "runId" | "usage">,
): Ledger | undefined {
	const run = stored.runs.find((other) => other.runId === runId);
	return run?.settled?.usage === "unknown" &&
		!run.settled.reportedLate &&
		usage !== "unknown"
		? replaceRun(stored, {
				...run,
				settled: { ...run.settled, reportedLate: true },
			})
		: undefined;
}

/** Counts a completed implementation as unsuccessful once review rejects it. */
export function rejectAttempt(stored: Ledger, runId: string): Ledger {
	const ledger = parseInput(ledgerSchema, stored, "ledger");
	const run = ledger.runs.find((r) => r.runId === runId);
	if (
		run?.role !== "implementer" ||
		!run.settled ||
		run.settled.outcome === "infrastructure-failure"
	)
		throw Error(`No completed implementation to reject: ${runId}`);
	const settled = { ...run.settled, reviewRejected: true as const };
	return replaceRun(ledger, { ...run, settled });
}

/** A person stopped this run. It is no failure, and ends a row of them. */
export const forgiveRun = (stored: Ledger, runId: string): Ledger => ({
	runs: stored.runs.map((run) =>
		run.runId === runId && run.settled
			? { ...run, settled: { ...run.settled, attemptForgiven: true } }
			: run,
	),
});

/** Starts the count of attempts again after a human dealt with the ticket. */
export function renewAttempts(stored: Ledger, ticket: number): Ledger {
	const ledger = parseInput(ledgerSchema, stored, "ledger");
	return {
		runs: ledger.runs.map((run) =>
			run.ticket === ticket && run.settled
				? { ...run, settled: { ...run.settled, attemptForgiven: true } }
				: run,
		),
	};
}
