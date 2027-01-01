import { z } from "zod";
import { workEvent } from "../../../packages/distribution/src/index.js";
import type { ScheduledWork } from "../../../packages/lifecycle/src/index.js";
import type { FactoryEvent } from "../../../packages/pipeline/src/index.js";
import type { GitHubClient } from "./client.js";
import { authorizingLabel, contentDigest } from "./issues.js";
import { ticketOfBranch } from "./pulls.js";

const number = z.number().int().positive();
const issueEvent = z.object({
	action: z.string(),
	issue: z.object({
		number,
		title: z.string(),
		body: z.string().nullish(),
		updated_at: z.iso.datetime(),
		pull_request: z.unknown().optional(),
	}),
	label: z.object({ name: z.string() }).nullish(),
});
const pullRequestEvent = z.object({
	pull_request: z.object({ head: z.object({ ref: z.string() }) }),
});
const workflowEvent = z.object({
	workflow_run: z.object({ head_branch: z.string().nullable() }),
	repository: z.object({ default_branch: z.string() }),
});
const dispatchEvent = z.object({
	action: z.literal(workEvent),
	client_payload: z.object({ ticket: number }),
});

/**
 * Reads what GitHub says started a workflow. An event only tells where to look:
 * the state of a ticket always comes from GitHub itself. The one exception is
 * the text of a ticket at the moment somebody authorized it.
 */
export function readEvent(name: string, payload: unknown): FactoryEvent {
	switch (name) {
		case "issues":
		case "issue_comment": {
			const { action, issue, label } = issueEvent.parse(payload);
			if (issue.pull_request)
				return { kind: "pull-request", pullRequest: issue.number };
			const isAuthorization =
				name === "issues" &&
				action === "labeled" &&
				label?.name.toLowerCase() === authorizingLabel;
			return {
				kind: "ticket",
				ticket: issue.number,
				...(isAuthorization && {
					authorized: {
						contentDigest: contentDigest(issue.title, issue.body ?? ""),
						at: new Date(issue.updated_at),
					},
				}),
			};
		}
		case "pull_request_target": {
			const { pull_request: pull } = pullRequestEvent.parse(payload);
			const ticket = ticketOfBranch(pull.head.ref);
			return ticket === undefined
				? { kind: "ignored", reason: "The factory did not open this" }
				: { kind: "ticket", ticket };
		}
		case "workflow_run": {
			const { workflow_run: run, repository } = workflowEvent.parse(payload);
			if (run.head_branch === repository.default_branch)
				return { kind: "development-checks" };
			const ticket = ticketOfBranch(run.head_branch ?? "");
			return ticket === undefined
				? { kind: "ignored", reason: "The factory did not start this" }
				: { kind: "checks", ticket };
		}
		case "repository_dispatch":
			return {
				kind: "work",
				ticket: dispatchEvent.parse(payload).client_payload.ticket,
			};
		case "schedule":
			return { kind: "recover" };
		case "workflow_dispatch":
			return { kind: "recover", isByHand: true };
		default:
			return { kind: "ignored", reason: `Nothing to do for ${name}` };
	}
}

/**
 * Starts work by sending the project's own workflow a message. The message
 * names the ticket and no more, since the records say what to do.
 */
export function workStarter(client: GitHubClient, tasks: readonly string[]) {
	return async (ticket: number, { task }: ScheduledWork) => {
		if (!tasks.includes(task)) return;
		await client.send(
			"POST",
			"/dispatches",
			{ event_type: workEvent, client_payload: { ticket } },
			z.unknown(),
		);
	};
}
