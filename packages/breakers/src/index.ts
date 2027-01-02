import { z } from "zod";
import type { ProjectConfig } from "../../config/src/index.js";

/** What the factory can stop doing while the rest of it goes on. */
const operationSchema = z.enum([
	/** Starting an agent that changes code. */
	"implementation",
	/** Starting an agent that reviews. */
	"review",
	/**
	 * Merging a pull request. A pause also stops telling people that they can. A
	 * switch is only about merges by the factory.
	 */
	"merge",
	/** Opening tickets of the factory's own. */
	"ticket-creation",
]);
export type PausableOperation = z.infer<typeof operationSchema>;

type Breaker = keyof ProjectConfig["breakers"];
/** What each breaker counts, and what it stops when there is too much of it. */
const breakers = {
	failedImplementations: {
		stops: ["implementation"],
		what: "implementations in a row that did not deliver a usable change",
	},
	failedChecks: {
		stops: ["implementation"],
		what: "changes in a row that failed the project's checks",
	},
	outages: {
		stops: ["implementation", "review"],
		what: "runs in a row that ended without a result",
	},
	unresolvedDisputes: {
		stops: ["implementation"],
		what: "disputes between agents within a week that they could not settle",
	},
	failedVerifications: {
		stops: ["merge"],
		what: "merges in a row that failed their checks on the development branch",
	},
	createdTickets: {
		stops: ["ticket-creation"],
		what: "tickets that the factory opened within a week",
	},
	dailyAiCost: {
		stops: ["implementation", "review"],
		what: "spending within a day",
	},
} satisfies Record<Breaker, { stops: PausableOperation[]; what: string }>;
const breakerSchema = z.enum(Object.keys(breakers) as [Breaker]);

const problemSchema = z.strictObject({
	breaker: breakerSchema,
	at: z.iso.datetime(),
	ticket: z.number().int().positive(),
	detail: z.string(),
});
type Problem = z.infer<typeof problemSchema>;

const pauseSchema = z.strictObject({
	id: z.string().regex(/^\w+$/),
	breaker: breakerSchema,
	operations: z.array(operationSchema),
	at: z.iso.datetime(),
	/** What made it necessary. */
	problems: z.array(problemSchema),
	/** The issue that tells people about it, and that they close to end it. */
	notice: z.number().int().positive().optional(),
	/** The person who ended it. */
	resumed: z
		.strictObject({ by: z.string().min(1), at: z.iso.datetime() })
		.optional(),
	/** How far GitHub shows it. */
	shown: z.enum(["paused", "resumed"]).optional(),
});
export type Pause = z.infer<typeof pauseSchema>;

/** Problems that still count, and every pause there has been. */
export const operationsSchema = z.strictObject({
	problems: z.array(problemSchema),
	pauses: z.array(pauseSchema),
});
export type Operations = z.infer<typeof operationsSchema>;
export const nothingPaused: Operations = { problems: [], pauses: [] };

const day = 86_400_000;
/** Older problems say little about how the factory works now. */
const memory = 7 * day;

const isActive = (pause: Pause) => pause.resumed === undefined;
/** The pause that stops an operation, if one does. */
export const pauseOf = (
	{ pauses }: Operations,
	operation: PausableOperation,
): Pause | undefined =>
	pauses.find(
		(pause) => isActive(pause) && pause.operations.includes(operation),
	);
export const activePauses = ({ pauses }: Operations) => pauses.filter(isActive);
/** Pauses of which GitHub does not show the latest yet. */
export const unshownPauses = ({ pauses }: Operations) =>
	pauses.filter(
		(pause) => pause.shown !== (isActive(pause) ? "paused" : "resumed"),
	);

/** Pauses what a breaker stops. Only a person can end that. */
function trip(
	operations: Operations,
	breaker: Breaker,
	at: string,
	problems: Problem[],
): Operations {
	const { pauses } = operations;
	return {
		problems: operations.problems.filter((other) => other.breaker !== breaker),
		pauses: [
			...pauses,
			{
				id: `p${pauses.length + 1}`,
				breaker,
				operations: breakers[breaker].stops,
				at,
				problems,
			},
		],
	};
}
const isTripped = (operations: Operations, breaker: Breaker) =>
	activePauses(operations).some((pause) => pause.breaker === breaker);

/** Counts a problem, and pauses what it affects once there are too many. */
export function count(
	{ breakers: limits }: ProjectConfig,
	operations: Operations,
	problem: Problem,
): Operations {
	const { breaker, at } = problem;
	// It is known already. Counting starts again when a person has dealt with it.
	if (isTripped(operations, breaker)) return operations;
	const problems = [
		...operations.problems.filter(
			(other) => new Date(at).getTime() - new Date(other.at).getTime() < memory,
		),
		problem,
	];
	const same = problems.filter((other) => other.breaker === breaker);
	const next = { ...operations, problems };
	return same.length >= (limits[breaker] ?? Number.POSITIVE_INFINITY)
		? trip(next, breaker, at, same)
		: next;
}

/** Starts a count of problems in a row again, because something went well. */
export const forget = (operations: Operations, breaker: Breaker): Operations =>
	operations.problems.some((other) => other.breaker === breaker)
		? {
				...operations,
				problems: operations.problems.filter(
					(other) => other.breaker !== breaker,
				),
			}
		: operations;

/** Pauses all agents when they spent too much within a day. */
export function watchSpending(
	{ breakers: { dailyAiCost: most } }: ProjectConfig,
	operations: Operations,
	{ ticket, at }: Pick<Problem, "ticket" | "at">,
	spentSince: (start: Date) => number,
): Operations {
	const breaker = "dailyAiCost";
	if (most === undefined || isTripped(operations, breaker)) return operations;
	// What a person knew when they ended the last pause does not count again.
	const resumed = operations.pauses.flatMap((pause) =>
		pause.breaker === breaker && pause.resumed
			? new Date(pause.resumed.at).getTime()
			: [],
	);
	const start = Math.max(new Date(at).getTime() - day, ...resumed);
	const spent = spentSince(new Date(start));
	if (spent < most) return operations;
	const detail = `Runs cost ${spent}, and ${most} is allowed`;
	return trip(operations, breaker, at, [{ breaker, at, ticket, detail }]);
}

/** Changes what is recorded about one pause. */
export const withPause = (
	operations: Operations,
	id: string,
	change: { [K in keyof Pause]?: Pause[K] | undefined },
): Operations => ({
	...operations,
	pauses: operations.pauses.map((pause) =>
		pause.id === id
			? pauseSchema.parse(JSON.parse(JSON.stringify({ ...pause, ...change })))
			: pause,
	),
});

const names: Record<PausableOperation, string> = {
	implementation: "work on changes",
	review: "reviews",
	merge: "merges",
	"ticket-creation": "new tickets of its own",
};
/** The words of the issue that tells people about a pause. */
export function noticeOf(pause: Pause) {
	const stopped = pause.operations.map((operation) => names[operation]);
	const { length } = pause.problems;
	return {
		title: `The factory paused ${stopped.join(" and ")}`,
		body: [
			pause.breaker === "dailyAiCost"
				? "The agents spent more within a day than the project allows."
				: `There were ${length} ${breakers[pause.breaker].what}.`,
			pause.problems
				.map(({ at, ticket, detail }) =>
					`- ${at}, ticket ${ticket}: ${detail}`.replace(/\s+/g, " "),
				)
				.join("\n"),
			"Work that was under way still ends, and everything else goes on.",
			"**To resume, find the cause and then close this issue.** That takes write access to the project. The factory opens the issue again when somebody else closes it.",
		].join("\n\n"),
	};
}
