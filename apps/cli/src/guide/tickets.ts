import { z } from "zod";
import { GitHubError } from "../../../../adapters/github/src/http.js";
import { authorizationReader } from "../../../../adapters/github/src/issues.js";
import { readResources } from "../../../../adapters/github/src/provisioning.js";
import { ticketOfBranch } from "../../../../adapters/github/src/pulls.js";
import { readVariable } from "../../../../adapters/github/src/variables.js";
import type { ProjectConfig } from "../../../../packages/config/src/index.js";
import { workflowPath } from "../../../../packages/distribution/src/index.js";
import type { TicketState } from "../../../../packages/lifecycle/src/index.js";
import { masterSwitch } from "../../../../packages/switches/src/index.js";
import { type Project, pages } from "./project.js";

export const lastStep = "Your first ticket and the merge rule";
/** What somebody picks who comes back after the setup. */
export const lastStepChoice = `Go on with the last step: ${lastStep.toLowerCase()}`;

export const issueSchema = z.object({
	number: z.number(),
	title: z.string(),
	body: z.string().nullish(),
	state: z.string(),
	state_reason: z.string().nullish(),
	user: z.object({ login: z.string() }).nullish(),
	labels: z.array(z.object({ name: z.string() })),
	pull_request: z.unknown().optional(),
});
export type Issue = z.infer<typeof issueSchema>;
export const ticketPage = (project: Project, ticket: number) =>
	`${pages(project).issues}/${ticket}`;

/** Whether GitHub has no such thing, or no longer. */
export const isMissing = (error: unknown) =>
	error instanceof GitHubError && error.kind === "not-found";

/** Trouble that passes by itself, such as a lost connection. */
export const isPassing = (error: unknown): error is GitHubError =>
	error instanceof GitHubError &&
	["unavailable", "rate-limited"].includes(error.kind);
/** A connection can be gone for a while, and a later look tells the same. */
export function whenAway(error: unknown): undefined {
	if (!isPassing(error)) throw error;
}

const pullSchema = z.object({
	number: z.number(),
	merged_at: z.string().nullable(),
	head: z.object({
		ref: z.string(),
		sha: z.string(),
		repo: z.object({ full_name: z.string() }).nullish(),
	}),
});
/**
 * The latest pull requests of the factory, with the ticket that each is for.
 * Anybody can give a branch of a fork the same name, so those are left out.
 */
export async function factoryPulls(
	{ client, repository }: Project,
	state: "open" | "closed",
) {
	const latest = await client.get(
		`/pulls?state=${state}&sort=updated&direction=desc&per_page=100`,
		z.array(pullSchema),
	);
	return latest.flatMap(({ number, merged_at, head }) => {
		const ticket = ticketOfBranch(head.ref);
		return ticket === undefined || head.repo?.full_name !== repository
			? []
			: [{ ticket, number, isMerged: merged_at !== null, commit: head.sha }];
	});
}

/**
 * Who approved a ticket, as the factory sees it. The guide does not know the name
 * of the engineering App, so it ignores what any bot did to the label.
 */
export const approvalReader = (
	{ client }: Project,
	{ authorization }: ProjectConfig,
) =>
	authorizationReader(client, {
		isOwn: ({ type }) => type === "Bot",
		viaApps: authorization?.viaApps,
	});

/** Whether somebody turned the whole factory off. A missing switch is on. */
export async function isFactoryOff({ client }: Project) {
	const found = await readVariable(client, masterSwitch);
	return found !== undefined && found.value !== "true";
}

/** What is turned off, so that the factory reports on nothing. */
export async function whatIsOff(project: Project) {
	if (await isFactoryOff(project)) return "factory";
	const { workflows } = await readResources(project.client);
	const own = workflows.find(({ path }) => path === workflowPath);
	return own && own.state !== "active" ? "workflow" : undefined;
}

/** States in which the factory goes on with a ticket by itself. */
const goingOn: TicketState[] = [
	"ready-for-agent",
	"blocked",
	"in-progress",
	"in-review",
	"needs-rework",
	"needs-approval",
	"ready-to-merge",
	"verifying",
];
export const numbers = (tickets: number[]) =>
	tickets.map((number) => `#${number}`).join(", ");

/**
 * Open tickets the factory finds when it starts: those it goes on with, which
 * costs money, those that wait for a person first, and new ones that nobody has
 * approved, which start no agent.
 */
export async function ticketsAtStart(project: Project, config: ProjectConfig) {
	const withLabel = async (state: TicketState) =>
		(
			await project.client.list(
				`/issues?state=open&labels=${state}`,
				issueSchema,
			)
		)
			.filter((found) => !found.pull_request)
			.map(({ number }) => number);
	const inOrder = (found: Iterable<number>) =>
		[...new Set(found)].sort((a, b) => a - b);
	// An approval can be older than the last words of a ticket. The factory then
	// asks again, but this warns about it all the same.
	const approval = approvalReader(project, config);
	const goesOn = new Set((await Promise.all(goingOn.map(withLabel))).flat());
	const untouched: number[] = [];
	for (const number of await withLabel("needs-triage"))
		if (goesOn.has(number)) continue;
		else if (await approval(number)) goesOn.add(number);
		else untouched.push(number);
	const asking: number[] = [];
	// Many projects use such labels for issues that are not the factory's.
	for (const state of ["needs-info", "ready-for-human"] as const)
		for (const number of await withLabel(state))
			if (!goesOn.has(number) && (await approval(number))) asking.push(number);
	return {
		goesOn: inOrder(goesOn),
		asking: inOrder(asking),
		untouched: inOrder(untouched),
	};
}
