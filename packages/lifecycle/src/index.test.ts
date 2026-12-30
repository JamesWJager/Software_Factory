import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { parseProjectConfig } from "../../config/src/index.js";
import {
	newTicket,
	type TicketEvent,
	type TicketRecord,
	ticketStates,
	transition,
} from "./index.js";

const config = parseProjectConfig("autonomyLevel: 3");
const A = "a".repeat(40);
const B = "b".repeat(40);
const M = "f".repeat(40);
type Body = TicketEvent extends infer E
	? E extends TicketEvent
		? Omit<E, "id">
		: never
	: never;
let next = 0;
const event = (body: Body) =>
	({ id: `event-${next++}`, ...body }) as TicketEvent;

const ready: Body = {
	type: "triaged",
	outcome: "ready",
	authorizedBy: "owner",
};
const claimed: Body = { type: "claimed", runId: "run-1" };
const published = (head = A): Body => ({
	type: "published",
	runId: "run-1",
	pullRequest: 5,
	head,
});
const reviewed = (
	verdict: "approved" | "changes-requested",
	head = A,
	over = {},
): Body => ({
	type: "reviewed",
	head,
	verdict,
	humanApprovalRequired: false,
	attemptsLeft: true,
	...over,
});
const merged: Body = {
	type: "merged",
	pullRequest: 5,
	head: A,
	mergeCommit: M,
};

/** Applies events in order and fails if any of them is not accepted. */
function after(...bodies: Body[]): TicketRecord {
	return bodies.reduce((record, body) => {
		const result = transition(config, record, event(body));
		if (result.kind !== "applied")
			throw Error(`${body.type}: ${JSON.stringify(result)}`);
		return result.record;
	}, newTicket(7));
}
const apply = (record: TicketRecord, body: Body, settings = config) =>
	transition(settings, record, event(body));

it("names the states the lifecycle documents", () => {
	const documented = [
		...readFileSync("docs/ticket-lifecycle.md", "utf8").matchAll(
			/^\| `([a-z-]+)` \| (.+)\. \|$/gm,
		),
	].map((match) => [match[1], match[2]]);
	expect(Object.entries(ticketStates)).toEqual(documented);
});

it("takes an authorized ticket to a verified human merge", () => {
	const steps: [Body, string][] = [
		[ready, "ready-for-agent"],
		[claimed, "in-progress"],
		[published(), "in-review"],
		[reviewed("approved"), "ready-to-merge"],
		[merged, "verifying"],
		[{ type: "verified", mergeCommit: M, passed: true }, "completed"],
	];
	let record = newTicket(7);
	for (const [body, state] of steps) {
		const result = apply(record, body);
		if (result.kind !== "applied") throw Error(body.type);
		expect(result.record.state).toBe(state);
		record = result.record;
	}
});

it("returns the work to do as a plan and performs none of it", () => {
	const plan = (record: TicketRecord, body: Body) => {
		const before = structuredClone(record);
		const result = apply(record, body);
		expect(record).toEqual(before);
		return result.kind === "applied" ? result.plan : [];
	};
	expect(plan(after(), ready)).toEqual([
		{ type: "set-state", state: "ready-for-agent" },
		{ type: "schedule", task: "implement" },
	]);
	expect(plan(after(ready, claimed), published())).toEqual([
		{ type: "set-state", state: "in-review" },
		{ type: "schedule", task: "review", head: A },
	]);
	const review = after(ready, claimed, published());
	expect(plan(review, reviewed("changes-requested"))).toEqual([
		{ type: "set-state", state: "needs-rework" },
		{ type: "schedule", task: "rework", head: A },
	]);
	expect(
		plan(review, reviewed("approved", A, { humanApprovalRequired: true })),
	).toEqual([
		{ type: "set-state", state: "needs-approval" },
		{ type: "request-approval", head: A },
	]);
	const merging = after(ready, claimed, published(), reviewed("approved"));
	expect(plan(merging, merged)).toEqual([
		{ type: "set-state", state: "verifying" },
		{ type: "schedule", task: "verify", head: M },
	]);
	expect(
		plan(after(ready, claimed, published(), reviewed("approved"), merged), {
			type: "verified",
			mergeCommit: M,
			passed: true,
		}),
	).toEqual([
		{ type: "set-state", state: "completed" },
		{ type: "close-ticket" },
	]);
});

it("gives the same result for the same state, event and policy", () => {
	const record = after(ready, claimed);
	const once = event(published());
	expect(transition(config, record, once)).toEqual(
		transition(config, record, once),
	);
});

it("asks the reporter a question and reassesses the answer", () => {
	const result = apply(newTicket(7), {
		type: "triaged",
		outcome: "unclear",
		question: "Which currency?",
	});
	expect(result).toMatchObject({
		record: { state: "needs-info" },
		plan: [
			{ type: "set-state", state: "needs-info" },
			{ type: "ask-reporter", question: "Which currency?" },
		],
	});
	const waiting = after({
		type: "triaged",
		outcome: "unclear",
		question: "Which currency?",
	});
	expect(apply(waiting, { type: "clarified" })).toMatchObject({
		record: { state: "needs-triage" },
		plan: [
			{ type: "set-state", state: "needs-triage" },
			{ type: "schedule", task: "triage" },
		],
	});
});

it("holds a blocked ticket until its prerequisites are complete", () => {
	const blocked = after({ type: "triaged", outcome: "blocked", by: [3, 4] });
	expect(blocked.state).toBe("blocked");
	expect(apply(blocked, claimed).kind).toBe("rejected");
	expect(apply(blocked, { type: "unblocked" })).toMatchObject({
		record: { state: "needs-triage" },
	});
});

it("ignores an event it already handled", () => {
	const delivery = event(ready);
	const first = transition(config, newTicket(7), delivery);
	if (first.kind !== "applied") throw Error("Expected a transition");
	expect(transition(config, first.record, delivery)).toEqual({
		kind: "duplicate",
	});
	const later = after(ready, claimed);
	const replay = { ...delivery, id: later.handled[0] ?? "" };
	expect(transition(config, later, replay)).toEqual({ kind: "duplicate" });
});

it("leaves a new commit awaiting review when a review of the old one arrives", () => {
	const record = after(ready, claimed, published(A), {
		type: "head-changed",
		previous: A,
		head: B,
	});
	expect(record).toMatchObject({ state: "in-review", head: B });
	expect(apply(record, reviewed("approved", A))).toEqual({
		kind: "stale",
		reason: "other-revision",
	});
	expect(apply(record, reviewed("approved", B))).toMatchObject({
		record: { state: "ready-to-merge" },
	});
});

it.each([
	["needs-approval", { humanApprovalRequired: true }],
	["ready-to-merge", {}],
])("drops a decision made in %s when the branch moves", (state, over) => {
	const record = after(
		ready,
		claimed,
		published(),
		reviewed("approved", A, over),
	);
	expect(record.state).toBe(state);
	expect(
		apply(record, { type: "head-changed", previous: A, head: B }),
	).toMatchObject({
		record: { state: "in-review", head: B },
		plan: [
			{ type: "set-state", state: "in-review" },
			{ type: "schedule", task: "review", head: B },
		],
	});
});

it("ignores a late notice of a push it has already moved past", () => {
	const record = after(ready, claimed, published(A), {
		type: "head-changed",
		previous: A,
		head: B,
	});
	expect(apply(record, { type: "head-changed", previous: M, head: A })).toEqual(
		{ kind: "stale", reason: "other-revision" },
	);
});

it("lets a human approve only the revision under consideration", () => {
	const record = after(
		ready,
		claimed,
		published(),
		reviewed("approved", A, { humanApprovalRequired: true }),
	);
	expect(
		apply(record, { type: "approved", head: B, approvedBy: "owner" }),
	).toMatchObject({ kind: "stale" });
	expect(
		apply(record, { type: "approved", head: A, approvedBy: "owner" }),
	).toMatchObject({ record: { state: "ready-to-merge" } });
});

it("rejects results from a run that no longer owns the ticket", () => {
	const record = after(
		ready,
		claimed,
		{ type: "released", runId: "run-1" },
		{
			type: "claimed",
			runId: "run-2",
		},
	);
	expect(apply(record, published())).toEqual({
		kind: "stale",
		reason: "other-run",
	});
	expect(
		apply(record, { type: "failed", runId: "run-1", attemptsLeft: true }),
	).toMatchObject({ kind: "stale" });
	expect(apply(record, { type: "released", runId: "run-1" })).toMatchObject({
		kind: "stale",
	});
});

it("returns released and failed work to where it was claimed from", () => {
	const rework = after(
		ready,
		claimed,
		published(),
		reviewed("changes-requested"),
		{ type: "claimed", runId: "run-2" },
	);
	expect(rework).toMatchObject({ state: "in-progress", pullRequest: 5 });
	const failed: Body = { type: "failed", runId: "run-2", attemptsLeft: true };
	expect(apply(rework, failed)).toMatchObject({
		record: { state: "needs-rework", pullRequest: 5 },
	});
	expect(
		apply(after(ready, claimed), { ...failed, runId: "run-1" }),
	).toMatchObject({ record: { state: "ready-for-agent" } });
});

it("refuses to open a second pull request for the same ticket", () => {
	const rework = after(
		ready,
		claimed,
		published(),
		reviewed("changes-requested"),
		claimed,
	);
	expect(apply(rework, { ...published(B), pullRequest: 6 } as Body)).toEqual({
		kind: "rejected",
		reason: "other-pull-request",
	});
	expect(apply(rework, published(B))).toMatchObject({
		record: { state: "in-review", head: B, pullRequest: 5 },
	});
});

it("hands the ticket to a human once attempts run out", () => {
	const exhausted = { attemptsLeft: false };
	expect(
		apply(after(ready, claimed), {
			type: "failed",
			runId: "run-1",
			...exhausted,
		}),
	).toMatchObject({
		record: { state: "ready-for-human" },
		plan: [
			{ type: "set-state", state: "ready-for-human" },
			{ type: "notify-owner", reason: "attempts-exhausted" },
		],
	});
	expect(
		apply(
			after(ready, claimed, published()),
			reviewed("changes-requested", A, exhausted),
		),
	).toMatchObject({ record: { state: "ready-for-human" } });
});

it("keeps the ticket open and calls a human when verification fails", () => {
	const verifying = after(
		ready,
		claimed,
		published(),
		reviewed("approved"),
		merged,
	);
	const result = apply(verifying, {
		type: "verified",
		mergeCommit: M,
		passed: false,
	});
	expect(result).toMatchObject({
		record: { state: "ready-for-human" },
		plan: [
			{ type: "set-state", state: "ready-for-human" },
			{ type: "notify-owner", reason: "verification-failed" },
		],
	});
	expect(
		apply(verifying, { type: "verified", mergeCommit: B, passed: true }),
	).toEqual({ kind: "stale", reason: "other-revision" });
});

it("verifies a change a human merged early and tells the owner", () => {
	expect(apply(after(ready, claimed, published()), merged)).toMatchObject({
		record: { state: "verifying" },
		plan: [
			{ type: "set-state", state: "verifying" },
			{ type: "schedule", task: "verify", head: M },
			{ type: "notify-owner", reason: "merged-before-ready" },
		],
	});
});

it("verifies a merge of commits it had not heard about", () => {
	const record = after(ready, claimed, published(), reviewed("approved"));
	expect(apply(record, { ...merged, head: B } as Body)).toMatchObject({
		record: { state: "verifying", head: B, mergeCommit: M },
		plan: [
			{ type: "set-state" },
			{ type: "schedule", task: "verify", head: M },
			{ type: "notify-owner", reason: "merged-before-ready" },
		],
	});
	expect(apply(record, { ...merged, pullRequest: 6 } as Body)).toEqual({
		kind: "rejected",
		reason: "other-pull-request",
	});
});

it("does not verify the same merge twice", () => {
	const failed = after(ready, claimed, published(), merged, {
		type: "verified",
		mergeCommit: M,
		passed: false,
	});
	expect(apply(failed, merged)).toEqual({
		kind: "stale",
		reason: "other-revision",
	});
});

it("tracks pushes made while a human holds the ticket", () => {
	const held = after(ready, claimed, published(), {
		type: "escalated",
		reason: "disputed",
	});
	const pushed = apply(held, { type: "head-changed", previous: A, head: B });
	expect(pushed).toMatchObject({
		record: { state: "ready-for-human", head: B },
		plan: [],
	});
});

it("resumes rework, not a new implementation, on a returned pull request", () => {
	const record = after(
		ready,
		claimed,
		published(),
		{ type: "escalated", reason: "disputed" },
		{ type: "returned", returnedBy: "owner" },
	);
	expect(apply(record, ready)).toMatchObject({
		record: { state: "needs-rework" },
		plan: [
			{ type: "set-state", state: "needs-rework" },
			{ type: "schedule", task: "rework", head: A },
		],
	});
});

it("lets a human take any open ticket over and hand it back", () => {
	for (const record of [after(), after(ready, claimed), after(ready)]) {
		const taken = apply(record, { type: "escalated", reason: "disputed" });
		expect(taken).toMatchObject({ record: { state: "ready-for-human" } });
	}
	const taken = after(ready, { type: "escalated", reason: "disputed" });
	expect(apply(taken, ready).kind).toBe("rejected");
	expect(apply(taken, { type: "returned", returnedBy: "owner" })).toMatchObject(
		{ record: { state: "needs-triage" } },
	);
});

it("rejects every event once a ticket is completed", () => {
	const done = after(
		ready,
		claimed,
		published(),
		reviewed("approved"),
		merged,
		{
			type: "verified",
			mergeCommit: M,
			passed: true,
		},
	);
	for (const body of [
		ready,
		claimed,
		{ type: "escalated", reason: "disputed" } as Body,
	])
		expect(apply(done, body)).toEqual({
			kind: "rejected",
			reason: "invalid-transition",
		});
});

it("schedules only the work the autonomy level allows", () => {
	const at = (level: number) => parseProjectConfig(`autonomyLevel: ${level}`);
	expect(apply(after(), ready, at(1))).toMatchObject({
		record: { state: "ready-for-agent" },
		plan: [{ type: "set-state", state: "ready-for-agent" }],
	});
	expect(apply(after(ready, claimed), published(), at(2))).toMatchObject({
		plan: [
			{ type: "set-state", state: "in-review" },
			{ type: "notify-owner", reason: "review-needed" },
		],
	});
	expect(apply(after(ready), claimed, at(1))).toEqual({
		kind: "rejected",
		reason: "not-permitted",
	});
});

it.each([
	{ id: "x", type: "unknown" },
	{ id: "x", type: "claimed" },
	{ id: "", type: "clarified" },
	{ id: "x", type: "clarified", extra: true },
	{ id: "x", type: "published", runId: "r", pullRequest: 1, head: "main" },
	{ id: "x", type: "triaged", outcome: "ready" },
])("rejects a malformed event %j", (input) => {
	expect(() => transition(config, newTicket(7), input as TicketEvent)).toThrow(
		"Invalid ticket event",
	);
});
