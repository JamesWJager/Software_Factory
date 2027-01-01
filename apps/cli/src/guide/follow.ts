import { GitHubError } from "../../../../adapters/github/src/http.js";
import {
	type TicketState,
	ticketStates,
} from "../../../../packages/lifecycle/src/index.js";
import type { Project } from "./project.js";
import {
	type Issue,
	issueSchema,
	lastStepChoice,
	pullsFor,
	ticketPage,
} from "./tickets.js";
import type { Walk } from "./walk.js";

const stateOf = ({ labels }: Issue) => {
	const states = labels.flatMap(({ name }) =>
		Object.hasOwn(ticketStates, name) ? [name as TicketState] : [],
	);
	// The factory adds the next state before it takes the last one away.
	return states.length === 1 ? states[0] : undefined;
};
/** What each state of a ticket means for somebody who waits for it. */
const news: Record<TicketState, { text: string; isYours?: true }> = {
	"needs-triage": { text: "The factory looks at the ticket." },
	"needs-info": {
		text: "The factory has a question. Answer it in a comment on the ticket:",
		isYours: true,
	},
	"ready-for-agent": { text: "It waits for an agent." },
	blocked: { text: "It waits until another ticket is done." },
	"in-progress": {
		text: "An agent writes the change. This can take a while.",
	},
	"in-review": { text: "The factory checks the change." },
	"needs-rework": {
		text: "The checks found something, and the agent corrects it.",
	},
	"needs-approval": {
		text: "It needs your approval. Look at the change, and approve it in a review here:",
		isYours: true,
	},
	"ready-to-merge": {
		text: "It is ready. Look at the change, and merge it here:",
		isYours: true,
	},
	verifying: {
		text: "It is merged. The factory checks your branch once more.",
	},
	completed: { text: "It is done." },
	"ready-for-human": {
		text: "The factory could not finish it. The comments on the ticket say why, and what you can do:",
		isYours: true,
	},
};
const pause = 20_000;
/**
 * Two hours. An agent may take 90 minutes, and where GitHub reports no merge to
 * the factory, it looks once an hour.
 */
const patience = 360;

/** Follows a ticket until it is done. Returns false when it stops before that. */
export async function follow(walk: Walk, project: Project, ticket: number) {
	const { client } = project;
	const page = ticketPage(project, ticket);
	walk.say(`I follow ticket #${ticket} here. You find it on this page:`);
	walk.show(page);
	walk.say(
		`You can stop with Ctrl+C whenever you like. The factory goes on without this window. Start the guide again later, and choose "${lastStepChoice}".`,
	);
	let last: TicketState | undefined;
	let hasStarted = false;
	for (let looks = 0; looks < patience; looks++) {
		const found = await client
			.get(`/issues/${ticket}`, issueSchema)
			.catch((error: unknown) => {
				// A connection can be gone for a while. The ticket does not mind.
				if (
					error instanceof GitHubError &&
					["unavailable", "rate-limited"].includes(error.kind)
				)
					return undefined;
				throw error;
			});
		const state = found && stateOf(found);
		if (state && state !== last) {
			last = state;
			looks = 0;
			const { text, isYours } = news[state];
			if (state === "completed") walk.done(`Ticket #${ticket} is done`);
			else
				walk.say(
					state === "ready-for-agent" && hasStarted
						? "It waits for an agent again. A comment on the ticket says why."
						: text,
				);
			if (isYours) {
				const isChange = ["needs-approval", "ready-to-merge"].includes(state);
				const pull = isChange
					? (await pullsFor(project, ticket)).find(
							(found) => found.state === "open",
						)
					: undefined;
				walk.show(
					pull
						? `https://github.com/${project.repository}/pull/${pull.number}`
						: page,
				);
			}
			hasStarted ||= state === "in-progress";
			if (state === "ready-for-human") return false;
		}
		if (found?.state === "closed") {
			if (state === "completed") return true;
			if (found.state_reason !== "completed") {
				walk.warn(`Somebody closed ticket #${ticket} before it was done.`);
				return false;
			}
		}
		await walk.machine.wait(pause);
	}
	walk.say("Nothing has changed for two hours, so I stop looking.");
	return false;
}
