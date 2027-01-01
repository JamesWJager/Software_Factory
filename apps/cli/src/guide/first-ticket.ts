import { z } from "zod";
import { GitHubError } from "../../../../adapters/github/src/http.js";
import {
	authorizationReader,
	authorizingLabel,
} from "../../../../adapters/github/src/issues.js";
import type { ProjectConfig } from "../../../../packages/config/src/index.js";
import { type Project, pages } from "./project.js";
import { type Issue, issueSchema, ticketPage } from "./tickets.js";
import type { Walk } from "./walk.js";

type Draft = { title: string; body: string };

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
	return suggestions.find(
		({ file }) => !files.split("\n").some((path) => file.test(path)),
	);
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
							if (error instanceof GitHubError && error.kind === "not-found")
								return undefined;
							throw error;
						});
		if (found?.state === "open" && !found.pull_request) return found;
		walk.warn("That is not the number of an open ticket here.");
	}
}

const spending = ({ budgets }: ProjectConfig) => {
	const { maxCostPerTicket: ticket, maxMonthlyAiCost: month } = budgets;
	return `From then on it costs money: ${
		ticket === undefined
			? "without a limit for this ticket"
			: `up to $${ticket} of AI for this ticket`
	}, and ${
		month === undefined
			? "without a limit for the month"
			: `no more than $${month} in a month for all tickets together`
	}.`;
};

/** Sets the label as the person, and makes sure that it counts as theirs. */
async function authorize(
	walk: Walk,
	project: Project,
	config: ProjectConfig,
	{ number, labels }: Issue,
) {
	const { client } = project;
	const path = `/issues/${number}/labels`;
	// GitHub records nothing when somebody adds a label that is there.
	if (labels.some(({ name }) => name === authorizingLabel))
		await client.send(
			...(["DELETE", `${path}/${authorizingLabel}`, undefined] as const),
			z.unknown(),
		);
	await client.send("POST", path, { labels: [authorizingLabel] }, z.unknown());
	const authorization = authorizationReader(client, {
		isOwn: ({ type }) => type === "Bot",
		viaApps: config.authorization?.viaApps,
	});
	await walk.untilFixed(async () => {
		// GitHub may need a moment until it shows who did it.
		for (let look = 0; look < 6; look++) {
			if (await authorization(number)) return undefined;
			await walk.machine.wait(5_000);
		}
		return {
			text: "GitHub does not show the label as added by you, so the factory does not count it. That happens when your sign-in belongs to an App.",
			steps: [
				`Take the label ${authorizingLabel} off the ticket, if it is there.`,
				"Add it again on the page.",
			],
			page: ticketPage(project, number),
		};
	});
}

const show = (walk: Walk, { title, body }: Draft) => {
	walk.show(`${title}\n\n${body}`);
	walk.say();
};

/** Creates and approves a ticket after one yes to its exact words. */
async function startNew(
	walk: Walk,
	project: Project,
	config: ProjectConfig,
	draft: Draft,
	isPublic: boolean,
) {
	const { client } = project;
	walk.say("This is the ticket:");
	show(walk, draft);
	if (isPublic)
		walk.say("Your repository is public, so everybody can read it there.");
	walk.say(
		`I create it with the label ${authorizingLabel}, and the factory starts on it. ${spending(config)}`,
	);
	if (
		!(await walk.confirm(
			"Should I create this ticket and let the factory start?",
		))
	)
		return undefined;
	const made = await client.send("POST", "/issues", draft, issueSchema);
	await authorize(walk, project, config, made);
	return made.number;
}

/** Approves a ticket that exists, after a yes to its exact words. */
async function startExisting(
	walk: Walk,
	project: Project,
	config: ProjectConfig,
) {
	const { client } = project;
	const picked = await pickTicket(walk, project);
	if (!picked) return undefined;
	const { number } = picked;
	for (let ticket = picked; ; ) {
		const { title, body, user } = ticket;
		walk.say(
			`This is ticket #${number}, by ${user?.login ?? "somebody who is gone"}. Read all of it, because the agents do what it says:`,
		);
		show(walk, { title, body: body ?? "" });
		walk.say(
			`I give it the label ${authorizingLabel}, and the factory starts on it. ${spending(config)}`,
		);
		if (!(await walk.confirm(`Should the factory start on #${number}?`)))
			return undefined;
		// Somebody can change it while the person reads.
		const now = await client.get(`/issues/${number}`, issueSchema);
		if (now.title === title && now.body === body && now.state === "open") {
			await authorize(walk, project, config, now);
			return number;
		}
		walk.warn("Somebody changed the ticket just now.");
		if (now.state !== "open") return undefined;
		ticket = now;
	}
}

/** Helps to start one ticket. Nothing when the person leaves it for later. */
export async function startTicket(
	walk: Walk,
	project: Project,
	config: ProjectConfig,
	isPublic: boolean,
) {
	const suggestion = await suggestTicket(project);
	const open = await project.client.get(
		"/issues?state=open&per_page=100",
		z.array(issueSchema),
	);
	const ways: [string, (() => Promise<number | undefined>) | undefined][] = [];
	const begin = (draft: Draft) =>
		startNew(walk, project, config, draft, isPublic);
	if (suggestion)
		ways.push([
			`With a small ticket that I suggest: "${suggestion.title}"`,
			() => begin({ title: suggestion.title, body: suggestion.body }),
		]);
	ways.push([
		"With a small ticket of your own. I ask you for it, and write it down",
		async () => begin(await writeTicket(walk)),
	]);
	if (open.some((issue) => !issue.pull_request))
		ways.push([
			"With a ticket that is on GitHub already",
			() => startExisting(walk, project, config),
		]);
	ways.push(["Not now", undefined]);
	for (;;) {
		const answer = await walk.choose(
			"How do you want to start?",
			ways.map(([text]) => text),
		);
		const way = ways[answer]?.[1];
		if (!way) return undefined;
		try {
			const ticket = await way();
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
