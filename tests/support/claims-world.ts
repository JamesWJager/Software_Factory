import { expect } from "vitest";
import { createClient } from "../../adapters/github/src/client.js";
import { commenter } from "../../adapters/github/src/comments.js";
import { issueTracker } from "../../adapters/github/src/issues.js";
import { stateStore } from "../../adapters/github/src/state.js";
import { ticketOrchestrator } from "../../packages/claims/src/index.js";
import type {
	MergeGate,
	PullRequests,
} from "../../packages/claims/src/ports.js";
import { parseProjectConfig } from "../../packages/config/src/index.js";
import type { ScheduledWork } from "../../packages/lifecycle/src/index.js";
import { app, FakeGitHub } from "./fake-github.js";
import { permitted } from "./permitted.js";

export const a = "a".repeat(40);
export const b = "b".repeat(40);
export const c = "c".repeat(40);
export const usage = {
	tokens: 10,
	requests: 1,
	aiCost: 0,
	infrastructureCost: 0,
	generatedTickets: 0,
};
type Pull = Awaited<ReturnType<PullRequests["read"]>>;

export function setup(settings = "autonomyLevel: 3") {
	const github = new FakeGitHub();
	const clock = { now: new Date("2027-03-10T12:00:00Z") };
	const scheduled: [number, ScheduledWork][] = [];
	const pulls = new Map<number, Pull>();
	/** What people were told about commits, in order. */
	const gates: MergeGate[] = [];
	const published = new Map<string, { pullRequest: number; head: string }>();
	const client = () =>
		createClient({
			transport: permitted(github, "manage-tickets"),
			repository: "acme/shop",
			wait: async () => {},
		});
	/**
	 * A new process, which knows only what GitHub remembers. The owner can have
	 * changed the settings meanwhile.
	 */
	const start = (current = settings) => {
		const config = parseProjectConfig(current);
		return ticketOrchestrator({
			gate: {
				show: async (gate) => void gates.push(gate),
				read: async () => ({ checksHold: true, passed: [], isDisputed: false }),
			},
			config,
			store: stateStore(client()),
			tracker: issueTracker(client(), app.login, config.authorization?.viaApps),
			pulls: {
				async read(number) {
					const pull = pulls.get(number);
					if (!pull) throw Error(`No pull request ${number}`);
					return pull;
				},
				...commenter(client(), app.login),
				completePublication: async (_, runId) => published.get(runId),
			},
			mayWork: async () => undefined,
			mayStart: async () => ({}),
			schedule: async (ticket, work) => void scheduled.push([ticket, work]),
			now: () => clock.now,
			wait: async () => {},
		});
	};
	const tasks = () => scheduled.splice(0).map(([n, work]) => [n, work.task]);
	const labels = (n = 7) => github.issues.get(n)?.labels.map((l) => l.name);
	const later = (hours: number) => {
		clock.now = new Date(clock.now.getTime() + hours * 3_600_000);
	};
	return { github, start, tasks, labels, later, pulls, published, gates };
}
export type World = ReturnType<typeof setup>;

/** Takes a ticket through triage, the way its owner and a planner would. */
export async function ready(
	world: World,
	ticket = 7,
	viaApp?: { id: number; slug: string },
) {
	const { github, start } = world;
	github.addIssue(ticket, { labels: [{ name: "needs-triage" }] });
	const factory = start();
	await factory.open(ticket);
	github.label(ticket, "ready-for-agent", "owner", "labeled", viaApp);
	const { contentDigest } = await factory.read(ticket);
	const event = {
		type: "triaged",
		outcome: "ready",
		authorizedBy: "owner",
	} as const;
	expect(
		await factory.triage({
			ticket,
			id: `triage-${ticket}`,
			contentDigest,
			decision: { kind: "decided", event },
		}),
	).toMatchObject({ kind: "applied" });
	return factory;
}
export const claim = (factory: ReturnType<World["start"]>, runId = "run-1") =>
	factory.claim({ ticket: 7, runId, agent: "typescript" });
