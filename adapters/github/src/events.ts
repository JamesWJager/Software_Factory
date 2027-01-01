import { z } from "zod";
import { isClearingLabel } from "../../../packages/contracts/src/index.js";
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
const label = z.object({ name: z.string() });
const repository = z.object({ full_name: z.string() });
const pullRequestEvent = z.object({
	repository: repository.optional(),
	action: z.string().optional(),
	label: label.nullish(),
	pull_request: z.object({
		head: z.object({ ref: z.string(), repo: repository.nullish() }),
		labels: z.array(label).optional(),
	}),
});
const clearanceEvent = z.object({
	before: z.string().optional(),
	sender: z.object({ login: z.string() }),
	pull_request: z.object({
		number,
		updated_at: z.iso.datetime(),
		head: z.object({ sha: z.string() }),
	}),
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
 * the state of a ticket always comes from GitHub itself. The exceptions are the
 * text of a ticket at the moment somebody authorized it, and the commit that a
 * pull request had when it got the label for a clearance.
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
			const {
				action,
				label: changed,
				pull_request: pull,
				repository: here,
			} = pullRequestEvent.parse(payload);
			const isLabeling = action === "labeled" || action === "unlabeled";
			// Anybody can give a branch of their fork such a name.
			const isFork =
				here !== undefined && pull.head.repo?.full_name !== here.full_name;
			const ticket = isFork ? undefined : ticketOfBranch(pull.head.ref);
			if (!isLabeling && ticket !== undefined)
				return { kind: "ticket", ticket };
			if (
				isLabeling
					? !(changed && isClearingLabel(changed))
					: !pull.labels?.some(isClearingLabel)
			)
				return {
					kind: "ignored",
					reason: isLabeling
						? "No label of the factory"
						: "The factory did not open this",
				};
			const {
				before,
				sender,
				pull_request: about,
			} = clearanceEvent.parse(payload);
			return {
				kind: "clearance",
				pullRequest: about.number,
				before: action === "unlabeled" ? about.head.sha : before,
				...(action === "labeled" && {
					given: {
						head: about.head.sha,
						by: sender.login,
						at: new Date(about.updated_at),
					},
				}),
			};
		}
		case "workflow_run": {
			const { workflow_run: run, repository } = workflowEvent.parse(payload);
			if (run.head_branch === repository.default_branch)
				return { kind: "development-checks" };
			const ticket = ticketOfBranch(run.head_branch ?? "");
			return ticket === undefined
				? { kind: "clearance" }
				: { kind: "checks", ticket };
		}
		case "repository_dispatch":
			return {
				kind: "work",
				ticket: dispatchEvent.parse(payload).client_payload.ticket,
			};
		case "schedule":
		case "workflow_dispatch":
			return { kind: "recover" };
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
