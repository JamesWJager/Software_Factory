import { z } from "zod";
import { authorizationReader } from "../../../../adapters/github/src/issues.js";
import { branchOf } from "../../../../adapters/github/src/pulls.js";
import type { ProjectConfig } from "../../../../packages/config/src/index.js";
import type { TicketState } from "../../../../packages/lifecycle/src/index.js";
import { type Project, pages } from "./project.js";

/** What somebody picks who comes back after the setup. */
export const lastStepChoice =
	"Go on with the last step: your first ticket and the merge rule";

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

/** The factory's pull requests for a ticket, before any repair of it. */
export const pullsFor = ({ client }: Project, ticket: number) =>
	client.list(
		`/pulls?state=all&head=${client.owner}:${branchOf({ ticket })}`,
		z.object({
			number: z.number(),
			state: z.string(),
			merged_at: z.string().nullable(),
			head: z.object({ sha: z.string() }),
		}),
	);

/** States in which the factory goes on with a ticket by itself. */
const underway: TicketState[] = [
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
 * costs money, and new ones that nobody has approved, which start no agent.
 */
export async function ticketsAtStart(
	{ client }: Project,
	{ authorization }: ProjectConfig,
) {
	const issue = z.object({
		number: z.number(),
		labels: z.array(z.object({ name: z.string() })),
		pull_request: z.unknown().optional(),
	});
	const withLabel = async (state: TicketState) =>
		(await client.list(`/issues?state=open&labels=${state}`, issue))
			.filter(
				(found) =>
					!found.pull_request &&
					found.labels.some(({ name }) => name === state),
			)
			.map(({ number }) => number);
	const inOrder = (found: Iterable<number>) =>
		[...new Set(found)].sort((a, b) => a - b);
	// An approval can be older than the last words of a ticket. The factory then
	// asks again, but this warns about it all the same.
	const approval = authorizationReader(client, {
		isOwn: ({ type }) => type === "Bot",
		viaApps: authorization?.viaApps,
	});
	const goesOn = new Set((await Promise.all(underway.map(withLabel))).flat());
	const untouched: number[] = [];
	for (const number of await withLabel("needs-triage"))
		if (goesOn.has(number)) continue;
		else if (await approval(number)) goesOn.add(number);
		else untouched.push(number);
	return { goesOn: inOrder(goesOn), untouched: inOrder(untouched) };
}
