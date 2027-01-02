import {
	type TicketState,
	ticketStates,
} from "../../../../packages/lifecycle/src/index.js";
import { type Project, pages } from "./project.js";
import {
	factoryPulls,
	type Issue,
	isMissing,
	issueSchema,
	lastStepChoice,
	ticketPage,
	whenAway,
} from "./tickets.js";
import type { Walk } from "./walk.js";

const stateOf = ({ labels }: Issue) => {
	const states = labels.flatMap(({ name }) => {
		const state = name.toLowerCase();
		return Object.hasOwn(ticketStates, state) ? [state as TicketState] : [];
	});
	// The factory adds the next state before it takes the last one away.
	return states.length === 1 ? states[0] : undefined;
};

/**
 * What a state means for somebody who waits for it, and the page where it is
 * their turn.
 */
type News = { text: string; page?: "ticket" | "pull request" };
const merge: News = {
	text: "It is ready for you. Look at the change, and merge it here. Then write any comment there, so that the factory notices at once:",
	page: "pull request",
};
const automatic: News = {
	text: "It is ready. With the merge rule on, the factory merges it when its turn comes, and a comment there says what it waits for. Without the rule, merge it yourself. The page:",
	page: "pull request",
};
const news: Record<Exclude<TicketState, "completed">, News> = {
	"needs-triage": {
		text: "The factory looks at the ticket. If this does not change, it wants your approval again, and a comment on the ticket says why.",
	},
	"needs-info": {
		text: "The factory has a question. Answer it in a comment on the ticket:",
		page: "ticket",
	},
	"ready-for-agent": {
		text: "It waits for an agent. If that takes more than a few minutes, look for a comment on the ticket that says why, or for an open issue that says the factory paused.",
	},
	blocked: { text: "It waits until another ticket is done." },
	"in-progress": {
		text: "An agent writes the change. This can take a while.",
	},
	"in-review": { text: "The factory checks the change." },
	"needs-rework": {
		text: "The checks found something, and the agent corrects it.",
	},
	"needs-approval": {
		text: "It needs your approval. Look at the change, and approve it in a review here. Then write any comment there, so that the factory notices at once:",
		page: "pull request",
	},
	"ready-to-merge": merge,
	verifying: {
		text: "It is merged. The factory checks your branch once more.",
	},
	"ready-for-human": {
		text: "The factory needs you to take over. A comment of the factory on the ticket says why, and what you can do:",
		page: "ticket",
	},
};

/** What to say when it is the person's turn on the pull request of a ticket. */
async function askForPull(
	project: Project,
	ticket: number,
	text: string,
): Promise<{ text: string; address?: string }> {
	const isOurs = (pull: { ticket: number }) => pull.ticket === ticket;
	const open = (await factoryPulls(project, "open")).find(isOurs);
	if (open)
		return {
			text,
			address: pages(project).pull(open.number),
		};
	return (await factoryPulls(project, "closed")).find(isOurs)?.isMerged
		? {
				text: "It is merged, but the factory has not noticed yet. It looks within the hour, or at once when somebody writes a comment here:",
				address: ticketPage(project, ticket),
			}
		: { text, address: ticketPage(project, ticket) };
}

const minute = 60_000;
const pause = minute / 3;
/**
 * An agent may take 90 minutes, and where GitHub reports no merge to the factory,
 * it looks once an hour.
 */
const patience = 120 * minute;

/**
 * Follows a ticket until it is done: the factory completed it, or a person checked
 * the work and closed it. Returns false when it stops before that.
 */
export async function follow(
	walk: Walk,
	project: Project,
	ticket: number,
	{
		isReviewed,
		mergesItself,
	}: {
		/** Whether the factory reviews the change. */
		isReviewed: boolean;
		/** Whether the owner lets the factory merge. */
		mergesItself: boolean;
	},
) {
	const page = ticketPage(project, ticket);
	walk.say(`I follow ticket #${ticket} here. You find it on this page:`);
	walk.show(page);
	walk.say(
		`You can stop with Ctrl+C whenever you like. The factory goes on without this window. Start the guide again later, and choose "${lastStepChoice}".`,
	);

	/** Says what is new. Returns the state it told about, to compare later. */
	async function tell(state: Exclude<TicketState, "completed">) {
		// Below level 3, nobody but the person looks at the change.
		const { text, page: where } =
			state === "in-review" && !isReviewed
				? merge
				: state === "ready-to-merge" && mergesItself
					? automatic
					: news[state];
		const said =
			where === "pull request"
				? await askForPull(project, ticket, text)
				: { text, address: where && page };
		walk.say(said.text);
		if (said.address) walk.show(said.address);
		return state;
	}

	let told: TicketState | undefined;
	let isCloseTold = false;
	for (let waited = 0; waited < patience; waited += pause) {
		const found = await project.client
			.get(`/issues/${ticket}`, issueSchema)
			.catch((error: unknown) =>
				isMissing(error) ? ("gone" as const) : whenAway(error),
			);
		if (found === "gone") {
			walk.warn(`Ticket #${ticket} is gone.`);
			return false;
		}
		const state = found && stateOf(found);
		if (found?.state === "closed") {
			const isDone = found.state_reason === "completed";
			if (isDone && (state === "completed" || state === "ready-for-human")) {
				walk.done(`Ticket #${ticket} is done`);
				return true;
			}
			if (!isDone) {
				walk.warn(`Somebody closed ticket #${ticket} before it was done.`);
				return false;
			}
			// A merge can close it too, while the factory still looks at the result.
			if (!isCloseTold && state !== "verifying") {
				isCloseTold = true;
				walk.say(
					`Somebody closed ticket #${ticket} as completed. It can take the factory up to an hour to notice.`,
				);
			}
		}
		if (state && state !== "completed" && state !== told) {
			// What can't be read now is told at the next look.
			told = (await tell(state).catch(whenAway)) ?? told;
			if (told === state) waited = 0;
		}
		await walk.machine.wait(pause);
	}
	walk.say(
		`Nothing has changed for ${patience / minute / 60} hours, so I stop looking.`,
	);
	return false;
}
