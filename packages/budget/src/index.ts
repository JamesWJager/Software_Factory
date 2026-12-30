import { z } from "zod";
import type { ProjectConfig } from "../../config/src/index.js";

const count = z.number().int().nonnegative();
const cost = z.number().nonnegative();
const identifier = z.string().trim().min(1);

const usageSchema = z.strictObject({
	tokens: count,
	requests: count,
	aiCost: cost,
	infrastructureCost: cost,
	generatedTickets: count,
});
export type Usage = z.infer<typeof usageSchema>;

/** Caps for one run. An absent cap means the project configured none. */
const limitsSchema = usageSchema
	.extend({ runtimeSeconds: count })
	.partial()
	.strict();
export type RunLimits = z.infer<typeof limitsSchema>;

const requestSchema = z.strictObject({
	runId: identifier,
	ticket: z.number().int().positive(),
	role: z.enum(["planner", "implementer", "reviewer"]),
	at: z.iso.datetime(),
	/** Ask for less than everything left, so that parallel runs can share it. */
	atMost: usageSchema.partial().strict().optional(),
});
export type RunRequest = z.infer<typeof requestSchema>;

const settlementSchema = z.strictObject({
	runId: identifier,
	outcome: z.enum(["succeeded", "rejected", "infrastructure-failure"]),
	usage: usageSchema,
});
export type Settlement = z.infer<typeof settlementSchema>;

export const ledgerSchema = z.strictObject({
	runs: z.array(
		requestSchema.omit({ atMost: true }).extend({
			limits: limitsSchema,
			settled: settlementSchema.omit({ runId: true }).optional(),
			/** Review rejected this implementation after it completed. */
			reviewRejected: z.literal(true).optional(),
		}),
	),
});
export type Ledger = z.infer<typeof ledgerSchema>;
type LedgerRun = Ledger["runs"][number];

export const emptyLedger: Ledger = { runs: [] };

type Meter = keyof Usage;
type Scope = "ticket" | "month";
/** Each configured cap: what it measures, over what, and its denial reason. */
const caps: {
	budget: keyof ProjectConfig["budgets"];
	meter: Meter;
	scope: Scope;
	reason: string;
}[] = [
	{
		budget: "maxTokensPerTicket",
		meter: "tokens",
		scope: "ticket",
		reason: "ticket-tokens",
	},
	{
		budget: "maxRequestsPerTicket",
		meter: "requests",
		scope: "ticket",
		reason: "ticket-requests",
	},
	{
		budget: "maxCostPerTicket",
		meter: "aiCost",
		scope: "ticket",
		reason: "ticket-cost",
	},
	{
		budget: "maxGeneratedTickets",
		meter: "generatedTickets",
		scope: "ticket",
		reason: "generated-tickets",
	},
	{
		budget: "maxMonthlyAiCost",
		meter: "aiCost",
		scope: "month",
		reason: "monthly-ai-cost",
	},
	{
		budget: "maxMonthlyInfrastructureCost",
		meter: "infrastructureCost",
		scope: "month",
		reason: "monthly-infrastructure-cost",
	},
];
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

const month = (at: string) => new Date(at).toISOString().slice(0, 7);
// Costs are sums of decimal fractions, so drop binary noise below a micro-unit.
const total = (values: number[]) =>
	Math.round(values.reduce((sum, value) => sum + value, 0) * 1e6) / 1e6;

/** An active run may still use all it was given, so it counts in full. */
const committed = (run: LedgerRun, meter: Meter) =>
	run.settled ? run.settled.usage[meter] : (run.limits[meter] ?? 0);

function parse<T>(schema: z.ZodType<T>, input: unknown, name: string): T {
	const result = schema.safeParse(input);
	if (result.success) return result.data;
	const fields = result.error.issues.map((i) => i.path.join(".") || "root");
	throw Error(`Invalid ${name}: ${[...new Set(fields)].join(", ")}`);
}

export function ticketUsage(ledger: Ledger, ticket: number) {
	const runs = ledger.runs.filter((run) => run.ticket === ticket);
	const used = (meter: Meter) =>
		total(runs.map((run) => run.settled?.usage[meter] ?? 0));
	return {
		tokens: used("tokens"),
		requests: used("requests"),
		aiCost: used("aiCost"),
		infrastructureCost: used("infrastructureCost"),
		generatedTickets: used("generatedTickets"),
		/** Unsuccessful implementations. Outages never use up an attempt. */
		attempts: runs.filter(
			(run) =>
				run.role === "implementer" &&
				(run.reviewRejected || run.settled?.outcome === "rejected"),
		).length,
		infrastructureFailures: runs.filter(
			(run) => run.settled?.outcome === "infrastructure-failure",
		).length,
	};
}

export type Admission =
	| { admitted: true; limits: RunLimits; ledger: Ledger }
	| { admitted: false; reasons: string[]; ledger: Ledger };

/**
 * Decides whether the project's budgets allow a run to start, and records it if
 * they do. The caller must save the returned ledger with a compare-and-swap:
 * two runs admitted from the same ledger would each count only themselves.
 */
export function admitRun(
	config: ProjectConfig,
	ledger: Ledger,
	input: RunRequest,
): Admission {
	const { atMost = {}, ...request } = parse(
		requestSchema,
		input,
		"run request",
	);
	const known = ledger.runs.find((run) => run.runId === request.runId);
	if (known) {
		if (known.ticket !== request.ticket || known.role !== request.role)
			throw Error(`Run ID reused: ${request.runId}`);
		return known.settled
			? { admitted: false, reasons: ["run-already-settled"], ledger }
			: { admitted: true, limits: known.limits, ledger };
	}
	const { budgets } = config;
	const reasons: string[] = [];
	const slot = request.role === "planner" ? undefined : slots[request.role];
	if (slot) {
		const active = ledger.runs.filter(
			(run) => run.role === request.role && !run.settled,
		).length;
		if (active >= (budgets[slot.budget] ?? Number.POSITIVE_INFINITY))
			reasons.push(slot.reason);
	}
	if (
		request.role === "implementer" &&
		ticketUsage(ledger, request.ticket).attempts >= budgets.maxAttempts
	)
		reasons.push("attempts");
	const limits: RunLimits = { ...atMost };
	if (budgets.maxRuntimeSeconds !== undefined)
		limits.runtimeSeconds = budgets.maxRuntimeSeconds;
	for (const { budget, meter, scope, reason } of caps) {
		const cap = budgets[budget];
		if (cap === undefined) continue;
		const inScope = ledger.runs.filter((run) =>
			scope === "ticket"
				? run.ticket === request.ticket
				: month(run.at) === month(request.at),
		);
		const left = total([cap, ...inScope.map((run) => -committed(run, meter))]);
		if (left <= 0) reasons.push(reason);
		else limits[meter] = Math.min(left, limits[meter] ?? left);
	}
	if (reasons.length) return { admitted: false, reasons, ledger };
	return {
		admitted: true,
		limits,
		ledger: { runs: [...ledger.runs, { ...request, limits }] },
	};
}

const replaceRun = (ledger: Ledger, next: LedgerRun): Ledger => ({
	runs: ledger.runs.map((run) => (run.runId === next.runId ? next : run)),
});

/** Records what a run used. Delivering the same result again changes nothing. */
export function settleRun(ledger: Ledger, input: Settlement): Ledger {
	const { runId, ...settled } = parse(
		settlementSchema,
		input,
		"run settlement",
	);
	const run = ledger.runs.find((r) => r.runId === runId);
	if (!run) throw Error(`Unknown run: ${runId}`);
	if (!run.settled) return replaceRun(ledger, { ...run, settled });
	if (JSON.stringify(run.settled) !== JSON.stringify(settled))
		throw Error(`Run already settled differently: ${runId}`);
	return ledger;
}

/** Counts a completed implementation as unsuccessful once review rejects it. */
export function rejectAttempt(ledger: Ledger, runId: string): Ledger {
	const run = ledger.runs.find((r) => r.runId === runId);
	if (
		run?.role !== "implementer" ||
		!run.settled ||
		run.settled.outcome === "infrastructure-failure"
	)
		throw Error(`No completed implementation to reject: ${runId}`);
	return replaceRun(ledger, { ...run, reviewRejected: true });
}
