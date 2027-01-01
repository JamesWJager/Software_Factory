import { z } from "zod";
import { GitHubError } from "../../../../adapters/github/src/http.js";
import { authorizingLabel } from "../../../../adapters/github/src/issues.js";
import type { ProjectConfig } from "../../../../packages/config/src/index.js";
import { type Project, pages } from "./project.js";
import {
	approvalReader,
	type Issue,
	isMissing,
	issueSchema,
	ticketPage,
	whenAway,
} from "./tickets.js";
import type { Walk } from "./walk.js";

type Draft = { title: string; body: string };
type Start = {
	walk: Walk;
	project: Project;
	config: ProjectConfig;
	isPublic: boolean;
};

const suggestions: (Draft & { file: RegExp })[] = [
	{
		file: /^readme(\.\w+)?$/i,
		title: "Add a README",
		body: `Somebody who finds this project should learn in a minute what it is and how to use it.

## Acceptance criteria

- [ ] There is a README.md that says in a few sentences what this project does
- [ ] It says how to install, start and test the project, with commands that this project has
- [ ] It has no more than 60 lines, and no other file changes`,
	},
	{
		file: /^(\.github\/|docs\/)?contributing(\.\w+)?$/i,
		title: "Explain how to work on this project",
		body: `Somebody who wants to change this project should know how to begin.

## Acceptance criteria

- [ ] There is a CONTRIBUTING.md that says how to set the project up, test it and propose a change
- [ ] Every command in it is one that this project has
- [ ] It has no more than 60 lines, and no other file changes`,
	},
];

/** A ticket for one new file, which is small and breaks nothing. */
async function suggestTicket({ git, branch }: Project) {
	const files = await git.read(
		...["ls-tree", "--name-only", `origin/${branch}`, "./"],
		...[".github/", "docs/"],
	);
	const found = suggestions.find(
		({ file }) => !files.split("\n").some((path) => file.test(path)),
	);
	return found && { title: found.title, body: found.body };
}

async function writeTicket(walk: Walk): Promise<Draft> {
	const askFor = async (question: string) => {
		for (;;) {
			const answer = (await walk.ask(question)).trim();
			if (answer) return answer;
			walk.warn("This needs a few words.");
		}
	};
	walk.say(
		"Choose something small, such as one page, one text or one button. Then it is cheap, and you see quickly whether everything works.",
	);
	const title = await askFor(
		"What should be different afterwards? One short sentence:",
	);
	const criteria = [
		await askFor("How can anybody see that it is done? Type one point:"),
	];
	for (;;) {
		const next = await walk.ask(
			"Type another point, or press Enter if that is all:",
		);
		if (!next.trim()) break;
		criteria.push(next.trim());
	}
	const notes = (
		await walk.ask(
			"Is there anything else an agent should know? Press Enter if not:",
		)
	).trim();
	return {
		title,
		body: [
			...(notes ? [notes, ""] : []),
			"## Acceptance criteria",
			"",
			...criteria.map((point) => `- [ ] ${point}`),
		].join("\n"),
	};
}

async function pickTicket(walk: Walk, { client }: Project) {
	for (;;) {
		const answer = (
			await walk.ask(
				"Type the number of the ticket, or press Enter to go back:",
			)
		).trim();
		if (!answer) return undefined;
		const [, number] = /^#?([1-9]\d{0,9})$/.exec(answer) ?? [];
		const found =
			number === undefined
				? undefined
				: await client
						.get(`/issues/${number}`, issueSchema)
						.catch((error: unknown) => {
							if (!isMissing(error)) throw error;
							return undefined;
						});
		if (found?.state === "open" && !found.pull_request) return found;
		walk.warn("That is not the number of an open ticket here.");
	}
}

const spending = ({ budgets, breakers }: ProjectConfig) => {
	const { maxCostPerTicket: ticket, ...together } = budgets;
	const { maxWeeklyAiCost: week, maxMonthlyAiCost: month } = together;
	const periods = [
		...(week === undefined ? [] : [`$${week} in a week`]),
		...(month === undefined ? [] : [`$${month} in a month`]),
	];
	const { dailyAiCost: day } = breakers;
	return `From then on it costs money: ${
		ticket === undefined
			? "without a limit for this ticket"
			: `up to $${ticket} of AI for this ticket`
	}, and ${
		periods.length
			? `no more than ${periods.join(" and ")} for all tickets together`
			: "without a limit for a week or a month"
	}.${
		day === undefined
			? ""
			: ` Once agents cost $${day} in 24 hours, all of them pause, until you close the issue that says so.`
	}`;
};

/**
 * Sets the label as the person, and makes sure that it counts as theirs. Once it
 * may be there, nothing that fails here hides that the ticket has started.
 */
async function approveTicket(
	{ walk, project, config }: Start,
	{ number, labels }: Issue,
) {
	const { client } = project;
	const path = `/issues/${number}/labels`;
	const approval = approvalReader(project, config);
	const earlier = (await approval(number))?.grant;
	// GitHub records nothing when somebody adds a label that is there.
	for (const { name } of labels)
		if (name.toLowerCase() === authorizingLabel)
			await client.send(
				...(["DELETE", `${path}/${encodeURIComponent(name)}`] as const),
				...([undefined, z.unknown()] as const),
			);
	await client
		.send("POST", path, { labels: [authorizingLabel] }, z.unknown())
		.catch((error: unknown) => {
			// Without an answer, GitHub may have done it.
			if (!(error instanceof GitHubError && error.mayHaveSucceeded))
				throw error;
		});
	await walk.untilFixed(async () => {
		// GitHub may need a moment until it shows who did it.
		for (let look = 0; look < 6; look++) {
			const latest = await approval(number).catch(whenAway);
			if (latest && latest.grant !== earlier) return undefined;
			await walk.machine.wait(5_000);
		}
		return {
			text: `GitHub does not show me yet that you added the label ${authorizingLabel} to #${number}. Either GitHub is slow, or your sign-in belongs to an App, and then the factory does not count it.`,
			steps: [
				"Look at the ticket on the page. If the label is missing, add it there.",
				"If it says that you added it with an App, take it off and add it there yourself.",
			],
			page: ticketPage(project, number),
		};
	});
}

const show = (walk: Walk, { title, body }: Draft) => {
	// GitHub's own form ends lines the way Windows does.
	walk.show(`${title}\n\n${body}`.replaceAll("\r\n", "\n"));
	walk.say();
};

/** Creates and approves a ticket after one yes to its exact words. */
async function startNew(start: Start, draft: Draft) {
	const { walk, project, config, isPublic } = start;
	walk.say("This is the ticket:");
	show(walk, draft);
	if (isPublic)
		walk.say("Your repository is public, so everybody can read it there.");
	walk.say(
		`I create it with the label ${authorizingLabel}, and the factory starts on it. ${spending(config)}`,
	);
	if (
		!(await walk.decide(
			"Should I create this ticket and let the factory start?",
		))
	)
		return undefined;
	const made = await project.client.send("POST", "/issues", draft, issueSchema);
	await approveTicket(start, made);
	return made.number;
}

/** Approves a ticket that exists, after a yes to its exact words. */
async function startExisting(start: Start) {
	const { walk, project, config } = start;
	const { client } = project;
	const picked = await pickTicket(walk, project);
	if (!picked) return undefined;
	const { number } = picked;
	const read = () => client.get(`/issues/${number}`, issueSchema);
	for (let ticket = picked; ; ) {
		const { title, body, user } = ticket;
		const isSame = (now: Issue) => now.title === title && now.body === body;
		walk.say(
			`This is ticket #${number}, by ${user?.login ?? "somebody who is gone"}. Read all of it, because the agents do what it says:`,
		);
		show(walk, { title, body: body ?? "" });
		walk.say(
			`I give it the label ${authorizingLabel}, and the factory starts on it. ${spending(config)}`,
		);
		if (!(await walk.decide(`Should the factory start on #${number}?`)))
			return undefined;
		// Somebody can change it while the person reads.
		ticket = await read();
		if (ticket.state !== "open") {
			walk.warn("Somebody closed the ticket just now.");
			return undefined;
		}
		if (isSame(ticket)) {
			await approveTicket(start, ticket);
			// The label covers the words of that moment, whoever wrote them.
			const approved = await read().catch(whenAway);
			if (!approved || isSame(approved)) return number;
			ticket = approved;
			await client
				.send(
					"DELETE",
					`/issues/${number}/labels/${authorizingLabel}`,
					undefined,
					z.unknown(),
				)
				.catch((error: unknown) => {
					// The factory takes it off when it starts.
					if (!isMissing(error)) throw error;
				});
			walk.warn(
				"Somebody changed the ticket while I added the label, so I took the label off again. If an agent works on it already, close the ticket to stop that:",
			);
			walk.show(ticketPage(project, number));
		} else walk.warn("Somebody changed the ticket just now.");
	}
}

/**
 * Lets the person choose a ticket to follow: one that is under way, or one that
 * starts after a yes to its words. Nothing when they leave it for later.
 */
export async function chooseTicket(
	start: Start,
	begun: number[],
	{ onlyBegun }: { onlyBegun: boolean },
): Promise<number | undefined> {
	const { walk, project } = start;
	const suggestion = await suggestTicket(project);
	const open = await project.client.get(
		"/issues?state=open&per_page=100",
		z.array(issueSchema),
	);
	const others = open.filter(
		({ number, pull_request }) => !pull_request && !begun.includes(number),
	);
	type Way = { text: string; go?: () => Promise<number | undefined> };
	const follow: Way[] = [
		// The latest ones, because the menu takes one digit.
		...begun.slice(-5).map((ticket) => ({
			text: `Follow #${ticket}, which is approved or under way already`,
			go: async () => ticket,
		})),
	];
	const begin: Way[] = [
		...(suggestion
			? [
					{
						text: `Start a small ticket that I suggest: "${suggestion.title}"`,
						go: () => startNew(start, suggestion),
					},
				]
			: []),
		{
			text: "Start a small ticket of your own. I ask you for it, and write it down",
			go: async () => startNew(start, await writeTicket(walk)),
		},
		...(others.length
			? [
					{
						text: "Start a ticket that is on GitHub already",
						go: () => startExisting(start),
					},
				]
			: []),
	];
	const ways: Way[] = [
		...follow,
		...(onlyBegun ? [] : begin),
		{ text: "Not now" },
	];
	for (;;) {
		const answer = await walk.choose(
			"What do you want to do?",
			ways.map(({ text }) => text),
		);
		const go = ways[answer]?.go;
		if (!go) return undefined;
		try {
			const ticket = await go();
			if (ticket !== undefined) return ticket;
		} catch (error) {
			if (!(error instanceof GitHubError)) throw error;
			walk.warn(
				`That did not work. ${error.message}. Look at your tickets before you try again, because it may be there all the same:`,
			);
			walk.show(pages(project).issues);
			return undefined;
		}
	}
}
