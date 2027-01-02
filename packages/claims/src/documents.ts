import { createHash } from "node:crypto";
import { z } from "zod";
import {
	nothingPaused,
	type Operations,
	operationsSchema,
} from "../../breakers/src/index.js";
import {
	emptyLedger,
	type Ledger,
	ledgerSchema,
} from "../../budget/src/index.js";
import { checkStates, parseInput } from "../../contracts/src/index.js";
import { decisionSchema, findingSchema } from "../../execution/src/index.js";
import {
	plannedOperationSchema,
	ticketRecordSchema,
} from "../../lifecycle/src/index.js";
import { type AuditEntry, auditSchema } from "./audit.js";
import { emptyLine, type Line, lineSchema } from "./line.js";
import type { Snapshot, StateStore } from "./ports.js";

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const pendingSchema = z.strictObject({
	/** Names this step, so that repeating it has no second effect. */
	id: z.string().regex(/^[\w.-]+$/),
	operation: plannedOperationSchema,
	/** When it was decided. */
	at: z.iso.datetime(),
});
export type Pending = z.infer<typeof pendingSchema>;

export const ticketDocumentSchema = z.strictObject({
	version: z.literal(1),
	record: ticketRecordSchema,
	/** Steps that were decided and saved, but not yet known to be done. */
	pending: z.array(pendingSchema),
	/** The latest authorization seen, and the words it was given for. */
	authorized: z
		.strictObject({
			grant: z.string().min(1),
			content: digest,
			/** GitHub reported these words with the approval. Otherwise they were the first that were seen after it. */
			reported: z.literal(true).optional(),
		})
		.optional(),
	/** The latest authorization a triage took into account. */
	assessedGrant: z.string().min(1).optional(),
	/** The words that were assessed and only lack an authorization. */
	awaitingAuthorization: digest.optional(),
	/** Agents that worked on the change. None of them may review it. */
	workers: z.array(z.string().min(1)).optional(),
	/** Reviews of a commit, under way or done. Another commit needs its own. */
	reviews: z
		.array(
			z.strictObject({
				runId: z.string().min(1),
				agent: z.string().min(1),
				head: z.string().regex(/^[a-f0-9]{40}$/),
				/** The words of the ticket that the change is judged by. */
				content: digest,
				result: z
					.strictObject({
						at: z.iso.datetime(),
						summary: z.string(),
						findings: z.array(findingSchema),
					})
					.optional(),
				/** The author disputes it, so the commit needs another look. */
				answered: z.literal(true).optional(),
			}),
		)
		.optional(),
	/** The run whose change is in the pull request, or that defended it last. */
	delivered: z
		.strictObject({ runId: z.string().min(1), agent: z.string().optional() })
		.optional(),
	/** What runs answered to their reviewers, on this pull request. */
	answers: z
		.array(
			z.strictObject({
				runId: z.string().min(1),
				at: z.iso.datetime(),
				/** The commit that the run left. Until it left one, nothing counts. */
				head: z
					.string()
					.regex(/^[a-f0-9]{40}$/)
					.optional(),
				correction: z
					.strictObject({ title: z.string(), description: z.string() })
					.optional(),
				/** Findings that the run did not follow. */
				disputes: z.array(
					findingSchema
						.pick({ severity: true, path: true, line: true, problem: true })
						.extend({ agent: z.string().min(1), reason: z.string().min(1) }),
				),
				/**
				 * Whether the reviewers insisted. It is forgiven once a human took the
				 * ticket, or another agent settled it.
				 */
				outcome: z.enum(["unresolved", "forgiven"]).optional(),
			}),
		)
		.optional(),
	/**
	 * Decisions about disputed findings by an agent that neither worked on the
	 * change nor reviewed it, under way or done.
	 */
	adjudications: z
		.array(
			z.strictObject({
				runId: z.string().min(1),
				agent: z.string().min(1),
				/** A decision covers this commit and these words, and no others. */
				head: z.string().regex(/^[a-f0-9]{40}$/),
				content: digest,
				/** What it was asked about. */
				findings: z.array(
					findingSchema
						.pick({ severity: true, path: true, line: true, problem: true })
						.extend({ agent: z.string().min(1) }),
				),
				/** In the order of the findings. */
				result: z
					.strictObject({
						at: z.iso.datetime(),
						summary: z.string(),
						decisions: z.array(decisionSchema),
					})
					.optional(),
				/** A human took the ticket since, so another one may be asked. */
				forgiven: z.literal(true).optional(),
			}),
		)
		.optional(),
	/** What checks said after each merge. Failures stay, whatever happens later. */
	verifications: z
		.array(
			z.strictObject({
				at: z.iso.datetime(),
				mergeCommit: z.string().regex(/^[a-f0-9]{40}$/),
				/** The commit that the checks ran on. */
				commit: z.string().regex(/^[a-f0-9]{40}$/),
				passed: z.boolean(),
				checks: z.array(
					z.strictObject({
						name: z.string(),
						state: z.enum(checkStates),
						detail: z.string().max(2_000),
					}),
				),
			}),
		)
		.optional(),
	/**
	 * Each time the factory brought the change up to date, tried to, or gave a
	 * conflict with the default branch to an agent.
	 */
	updates: z
		.array(
			z.strictObject({
				at: z.iso.datetime(),
				/** The finished commit, and the one of the default branch. */
				head: z.string().regex(/^[a-f0-9]{40}$/),
				onto: z.string().regex(/^[a-f0-9]{40}$/),
				/** GitHub did not do it, so nothing came of it. */
				refused: z.literal(true).optional(),
				/** Both change the same lines, so the author has to look at it. */
				conflict: z.literal(true).optional(),
			}),
		)
		.optional(),
	/** It repairs the development branch, so its merge must stay possible. */
	isRepair: z.literal(true).optional(),
	/** Who ended the wait for the result of a merge, by closing the ticket. */
	released: z
		.strictObject({
			/** The merge: its commit, or its plan while nobody knows more. */
			about: z.string(),
			/** Names the moment when it was closed. */
			closing: z.string(),
			by: z.string().optional(),
			/** They did it before they were asked, so it does not count. */
			isTooEarly: z.literal(true).optional(),
		})
		.optional(),
	/** The tickets whose merges it repairs. */
	repairs: z.array(z.number().int().positive()).optional(),
	/** Digest of the settings and the team that the last decision went by. */
	judgedUnder: z.string().optional(),
	/** Since when the project's checks on a commit are waited for. */
	waiting: z
		.strictObject({
			head: z.string().regex(/^[a-f0-9]{40}$/),
			since: z.iso.datetime(),
		})
		.optional(),
	/** Names what a switch last held back here, so that it is told only once. */
	held: z.string().optional(),
	/** Work that was started and has not shown up yet. */
	scheduled: z
		.strictObject({ operation: plannedOperationSchema, at: z.iso.datetime() })
		.optional(),
});
export type TicketDocument = z.infer<typeof ticketDocumentSchema> & {
	/** What to add to the audit records when this document is saved. */
	trail?: AuditEntry[];
};
export type Answer = NonNullable<TicketDocument["answers"]>[number];
export type Review = NonNullable<TicketDocument["reviews"]>[number];
export type Adjudication = NonNullable<TicketDocument["adjudications"]>[number];

/**
 * The commit of the default branch with which this one conflicts, as long as its
 * author has not settled that.
 */
export const conflictOf = (
	updates: TicketDocument["updates"],
	head: string | undefined,
) => {
	const last = updates?.at(-1);
	return last?.head === head && last?.conflict ? last.onto : undefined;
};

const ledgerDocumentSchema = z.strictObject({
	version: z.literal(1),
	ledger: ledgerSchema,
});

const ledgerPath = "ledger.json";
const operationsDocumentSchema = operationsSchema.extend({
	version: z.literal(1),
});
const operationsDocument = (operations: Operations) =>
	operationsDocumentSchema.parse({ version: 1, ...operations });
const operationsPath = "operations.json";
/** A file of its own, so that finding who is next takes no look at each ticket. */
const linePath = "line.json";
const auditPath = (ticket: number) => `audit/${ticket}.json`;
const ticketPath = (ticket: number) => `tickets/${ticket}.json`;
export const ticketsIn = (snapshot: Snapshot) =>
	snapshot.paths
		.flatMap((path) => /^tickets\/(\d+)\.json$/.exec(path)?.[1] ?? [])
		.map(Number)
		.sort((x, y) => x - y);

export const shortHash = (value: string) =>
	createHash("sha256").update(value).digest("hex").slice(0, 16);

export type State = {
	document: TicketDocument | undefined;
	ledger: Ledger;
	operations: Operations;
};

/** Adds to the audit records of a ticket, as soon as the document is saved. */
export const logged = (
	document: TicketDocument,
	...entries: AuditEntry[]
): TicketDocument => ({
	...document,
	trail: [...(document.trail ?? []), ...entries],
});

export function known(state: State, ticket: number) {
	if (!state.document) throw Error(`Ticket #${ticket} is not open here`);
	return state.document;
}

/** Reads what is paused, and what could lead to a pause. */
export async function loadOperations(snapshot: Snapshot): Promise<Operations> {
	const found = await snapshot.read(operationsPath);
	if (found === undefined) return nothingPaused;
	const { version: _, ...operations } = parseInput(
		operationsDocumentSchema,
		found,
		"operations document",
	);
	return operations;
}

/** Reads the turns of pull requests. Only merges and what shows them need it. */
export async function loadLine(snapshot: Snapshot): Promise<Line> {
	const found = await snapshot.read(linePath);
	return found === undefined
		? emptyLine
		: parseInput(lineSchema, found, "merge order document");
}

/** Reads one ticket and the budget ledger as they were at the same moment. */
export async function load(snapshot: Snapshot, ticket: number): Promise<State> {
	const [document, ledger, operations] = await Promise.all([
		snapshot.read(ticketPath(ticket)),
		snapshot.read(ledgerPath),
		loadOperations(snapshot),
	]);
	const parsed =
		document === undefined
			? undefined
			: parseInput(ticketDocumentSchema, document, "ticket document");
	if (parsed && parsed.record.ticket !== ticket)
		throw Error("Invalid ticket document: it belongs to another ticket");
	return {
		operations,
		document: parsed,
		ledger:
			ledger === undefined
				? emptyLedger
				: parseInput(ledgerDocumentSchema, ledger, "ledger document").ledger,
	};
}

async function withTrail(
	snapshot: Snapshot,
	ticket: number,
	trail: AuditEntry[],
) {
	const found = await snapshot.read(auditPath(ticket));
	const { entries } =
		found === undefined
			? { entries: [] }
			: parseInput(auditSchema, found, "audit document");
	return auditSchema.parse({
		version: 1,
		ticket,
		entries: [...entries, ...trail],
	});
}

export type Decision<T> = { result: T; message: string } & Partial<State> & {
		/** The order of merges, if it changed. */
		line?: Line | undefined;
	};

export type Decide<T> = (
	state: State,
	base: Snapshot,
) => Decision<T> | Promise<Decision<T>>;
/** Decides about one ticket and saves that. */
export type Save = <T>(ticket: number, decide: Decide<T>) => Promise<T>;

/**
 * Reads, decides and saves as one step. When somebody else saved in between,
 * the decision is made again from what is there now, so two processes can never
 * both act on the same state.
 */
async function save<T>(
	store: StateStore,
	wait: (milliseconds: number) => Promise<void>,
	what: string,
	decide: (base: Snapshot) => Promise<{
		result: T;
		message: string;
		changes: Record<string, unknown>;
	}>,
): Promise<T> {
	const attempts = 20;
	for (let attempt = 1; attempt <= attempts; attempt++) {
		const base = await store.snapshot();
		const { result, message, changes } = await decide(base);
		if (
			!Object.keys(changes).length ||
			(await store.commit(base, changes, message))
		)
			return result;
		// Spread the writers out, so that they do not keep meeting.
		await wait(Math.random() * 200 * attempt);
	}
	throw Error(`${what} changed too often to save a decision`);
}

/**
 * Decides about one ticket. The ticket, the ledger, the pauses and the audit
 * records change together, so a decision always comes with its record.
 */
export const change = <T>(
	store: StateStore,
	wait: (milliseconds: number) => Promise<void>,
	ticket: number,
	decide: Decide<T>,
): Promise<T> =>
	save(store, wait, `Ticket #${ticket}`, async (base) => {
		const state = await load(base, ticket);
		const { result, message, ...next } = await decide(state, base);
		const changes: Record<string, unknown> = {};
		if (next.document && next.document !== state.document) {
			const { trail = [], ...document } = next.document;
			changes[ticketPath(ticket)] = ticketDocumentSchema.parse(document);
			if (trail.length)
				changes[auditPath(ticket)] = await withTrail(base, ticket, trail);
		}
		if (next.operations && next.operations !== state.operations)
			changes[operationsPath] = operationsDocument(next.operations);
		if (next.line) changes[linePath] = lineSchema.parse(next.line);
		if (next.ledger && next.ledger !== state.ledger)
			changes[ledgerPath] = { version: 1, ledger: next.ledger };
		return { result, message, changes };
	});

/** Changes what is recorded about pauses, whatever tickets do meanwhile. */
export const changeOperations = (
	store: StateStore,
	wait: (milliseconds: number) => Promise<void>,
	message: string,
	decide: (operations: Operations) => Operations,
): Promise<boolean> =>
	save(store, wait, "The pauses", async (base) => {
		const operations = await loadOperations(base);
		const next = decide(operations);
		const isChanged = next !== operations;
		return {
			result: isChanged,
			message,
			changes: isChanged ? { [operationsPath]: operationsDocument(next) } : {},
		};
	});
