import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { stringify } from "yaml";
import {
	defaultWeekStart,
	type ProjectConfig,
	parseProjectConfig,
	weekdays,
} from "../../../../packages/config/src/index.js";
import { printable } from "../../../../packages/contracts/src/index.js";
import { readCompatibility } from "../../../../packages/distribution/src/index.js";
import {
	configPath,
	hasOwnConfig,
	previewMerging,
	readProjectFile,
	renderMerging,
} from "../../../../packages/installation/src/index.js";
import {
	askChoices,
	configure,
	linesFor,
	proposeChoices,
	type SettingName,
} from "../../../../packages/onboarding/src/index.js";
import {
	coversMerging,
	mergeTarget,
} from "../../../../packages/policy/src/index.js";
import { resolveProjectTeam } from "../../../../packages/registry/src/index.js";
import type { Project } from "./project.js";
import type { Option } from "./terminal.js";
import type { Walk } from "./walk.js";

type Answers = Partial<Record<SettingName, string>>;

/** Without a level and limits, a new project would do nothing or have no end. */
const suggested: Answers = {
	"autonomy-level": "3",
	"max-cost-per-ticket": "5",
	"max-monthly-ai-cost": "25",
};

/**
 * The project's choices on their way into its configuration. Until its files
 * are written they wait in a draft inside the folder .git, which is never
 * committed. It is an ordinary configuration, so it holds no secret.
 */
export async function openChoices(
	walk: Walk,
	project: Project,
	factoryRoot: string,
) {
	const { root, git } = project;
	const draft = resolve(
		root,
		await git.read("rev-parse", "--git-path", "software-factory-draft.yml"),
	);
	const readDraft = () => {
		try {
			return parseProjectConfig(readFileSync(draft, "utf8"));
		} catch {
			return undefined;
		}
	};
	const readProject = () => proposeChoices(factoryRoot, root);
	const isNew = readProjectFile(root, configPath) === undefined;
	const isOwn = () => hasOwnConfig(root);
	const resumed = isOwn() ? undefined : readDraft();
	let config =
		resumed ?? (isNew ? configure(readProject(), suggested) : readProject());

	const replace = (next: ProjectConfig) => {
		mkdirSync(dirname(draft), { recursive: true });
		writeFileSync(draft, stringify(next));
		config = next;
	};
	return {
		get config() {
			return config;
		},
		isOwn,
		replace,
		isResumed: resumed !== undefined,
		/** Takes new answers, or has the owner add them to a file of their own. */
		async set(answers: Answers) {
			const next = configure(config, answers);
			if (isDeepStrictEqual(next, config)) return;
			if (!isOwn()) return replace(next);
			const names = Object.keys(answers) as SettingName[];
			await walk.untilFixed(async () => {
				config = readProject();
				if (isDeepStrictEqual(configure(config, answers), config))
					return undefined;
				return {
					text: `${configPath} has to say this. You wrote that file yourself, so I leave it to you.`,
					lines: linesFor(next, names),
				};
			});
		},
		reload() {
			config = readProject();
		},
		/** The project's own file holds the choices from now on. */
		forgetDraft: () => rmSync(draft, { force: true }),
	};
}
export type Choices = Awaited<ReturnType<typeof openChoices>>;

const levels = {
	1: "It only plans. It does not work on tickets",
	2: "It works on tickets. Nobody reviews its changes but you",
	3: "It works on tickets and reviews the changes. You merge",
	4: "It works on tickets, reviews the changes and shows the order in which they get merged. You still merge",
};
/** What the level does, and whether the owner also lets the factory merge. */
function doings(config: ProjectConfig) {
	const branch = mergeTarget(config);
	return branch === undefined
		? levels[config.autonomyLevel]
		: `It works on tickets, reviews the changes and merges them into ${printable(branch)} by itself`;
}
/** Such as "Monday to Sunday". */
function weekOf({ weekStartsOn = defaultWeekStart }: ProjectConfig["budgets"]) {
	const first = weekdays.indexOf(weekStartsOn);
	return [first, first + 6]
		.map((day) => weekdays[day % 7] ?? "")
		.map((name) => name.charAt(0).toUpperCase() + name.slice(1))
		.join(" to ");
}
const names = (list: string[] | undefined, none: string) =>
	list?.length ? printable(list.join(", ")) : none;

/** An answer that somebody can pick, with what it means. */
type Pick = Option & { answer: string };
type Question = {
	setting: SettingName;
	label: string;
	/** What an answer looks like, for somebody whose answer did not fit. */
	example: string;
	/** What somebody has to know before they can answer. */
	advice?: string;
	/** All answers there are, when there are only a few. */
	picks?: Pick[];
};
type Row = Question & {
	/** What this choice is about, for somebody who has never seen it. */
	about: string;
	value: (config: ProjectConfig) => string;
	/** What else there is to settle after the answer. */
	followUp?: (config: ProjectConfig, branch: string) => Question | undefined;
};
const automaticMerges = (branch: string): Question => ({
	setting: "merge-into",
	label: "Automatic merges",
	example: `Only ${branch} or none fits.`,
	advice:
		"Level 4 alone merges nothing. This question decides whether the factory also merges its own pull requests by itself. It merges one at a time, once the checks and reviews have passed, and looks at the result before it goes on. If one conflicts with other merged work, an agent settles that, which costs another run and new reviews within your limits. What needs a person's approval still waits for yours.",
	picks: [
		{
			label: "I merge myself",
			about: "The factory prepares everything, and you press the button.",
			answer: "none",
		},
		{
			label: `The factory merges into ${printable(branch)} by itself`,
			about: "Nobody asks you before each merge.",
			answer: branch,
		},
	],
});
const weekStart: Question = {
	setting: "week-starts-on",
	label: "Week start",
	example: "Only a day fits.",
	advice:
		"If you use a Claude subscription, take the day on which Claude's own weekly limit starts again. Claude shows it under Settings > Usage. The factory always starts at 00:00 UTC, so the two can be a day or a little more apart. With a subscription, the dollars here are estimates of what the work would cost with an API key. They do not say how much of your plan is used.",
	picks: weekdays.map((day) => ({
		label: day.charAt(0).toUpperCase() + day.slice(1),
		answer: day,
	})),
};
const yesOrNo = (yes: Option, no: Option): Pick[] => [
	{ ...yes, answer: "yes" },
	{ ...no, answer: "no" },
];
/** Everything that step 1 settles, in the order the overview numbers it. */
const rows: Row[] = [
	{
		setting: "autonomy-level",
		label: "What it does",
		about: "How much the factory does by itself.",
		picks: [
			{
				label: "Level 1: only plan",
				about: "It sorts and plans tickets, and writes no code.",
				answer: "1",
			},
			{
				label: "Level 2: also write the code",
				about:
					"Agents work on your tickets and open pull requests. Nobody reviews them but you.",
				answer: "2",
			},
			{
				label: "Level 3: also review the code. I suggest this one",
				about:
					"Other agents check each change before you see it. You decide about every merge.",
				answer: "3",
			},
			{
				label: "Level 4: also put the merges in order",
				about:
					"It shows which pull request comes next. You still merge, unless you allow more in the question after this one.",
				answer: "4",
			},
		],
		value: (config) => `${doings(config)} (level ${config.autonomyLevel})`,
		example: "Only a level from 1 to 4 fits.",
		followUp: (config, branch) =>
			coversMerging(config) ? automaticMerges(branch) : undefined,
	},
	{
		setting: "max-cost-per-ticket",
		label: "Ticket limit",
		about:
			"The most that AI may cost for one ticket. When it is used up, a person takes over that ticket.",
		value: ({ budgets }) =>
			budgets.maxCostPerTicket === undefined
				? "No limit"
				: `$${budgets.maxCostPerTicket} of AI for one ticket`,
		example: "Type an amount in dollars, such as 5, or none for no limit.",
	},
	{
		setting: "pause-at-daily-ai-cost",
		label: "Daily pause",
		about:
			"An emergency brake. When AI has cost this much within 24 hours, all agents stop until you close the issue that says so.",
		value: ({ breakers: { dailyAiCost } }) =>
			dailyAiCost === undefined
				? "None"
				: `At $${dailyAiCost} of AI in 24 hours, until you end it`,
		example: "Type an amount in dollars, such as 10, or none for no pause.",
	},
	{
		setting: "max-weekly-ai-cost",
		label: "Weekly limit",
		about:
			"The most for all tickets together in a week. When it is used up, tickets wait for the next week.",
		value: ({ budgets }) =>
			budgets.maxWeeklyAiCost === undefined
				? "No limit"
				: `$${budgets.maxWeeklyAiCost} of AI in a week, ${weekOf(budgets)}`,
		example: "Type an amount in dollars, such as 15, or none for no limit.",
		followUp: ({ budgets }) =>
			budgets.maxWeeklyAiCost === undefined ? undefined : weekStart,
	},
	{
		setting: "max-monthly-ai-cost",
		label: "Monthly limit",
		about:
			"The most for all tickets together in a month. When it is used up, tickets wait for the next month.",
		value: ({ budgets }) =>
			budgets.maxMonthlyAiCost === undefined
				? "No limit"
				: `$${budgets.maxMonthlyAiCost} of AI in a month`,
		example: "Type an amount in dollars, such as 50, or none for no limit.",
	},
	{
		setting: "max-attempts",
		label: "Attempts",
		about:
			"How often agents try the same ticket again when it does not work out, before a person takes over.",
		value: ({ budgets }) => `${budgets.maxAttempts}, then a person takes over`,
		example: "Type a whole number, such as 3.",
	},
	{
		setting: "disabled-agents",
		label: "Left out",
		about:
			"Specialists that your project does not need, such as the one for React in a project without React. I looked at your files to suggest this.",
		value: ({ disabledAgents }) =>
			disabledAgents?.length
				? `Specialists for ${names(disabledAgents, "")}`
				: "No specialist",
		example:
			"Type names with commas between them, such as react, css, or none.",
	},
	{
		setting: "ci-workflows",
		label: "Your checks",
		about:
			"The workflows on GitHub that test your project. The factory waits for their results before it goes on.",
		value: ({ checks }) =>
			names(checks?.workflows, "It looks for results once an hour"),
		example:
			"Type the names of your workflows with commas between them, such as CI, Lint, or none.",
	},
	{
		setting: "require-up-to-date",
		label: "Merging",
		about:
			"Whether a pull request has to contain the latest state of your branch before it can be merged.",
		picks: yesOrNo(
			{
				label: "Only when it is up to date",
				about:
					"Finds changes that break only together before they are merged. Each merge makes the next pull request go through its checks, paid reviews and approval again.",
			},
			{
				label: "Also when it is a little behind",
				about:
					"Cheaper and faster. The factory finds such changes after the merge.",
			},
		),
		value: ({ pullRequests }) =>
			pullRequests?.requireUpToDate
				? "Only pull requests that are up to date"
				: "Also pull requests that are a little behind",
		example: "Only yes or no fits.",
	},
	{
		setting: "security-profile",
		label: "Security",
		about:
			"Which changes always need your own approval, whatever else you chose.",
		picks: [
			{
				label: "Personal",
				about:
					"For a project of your own. You approve changes to the factory itself, workflows, security, delivery and the database.",
				answer: "personal",
			},
			{
				label: "Team",
				about:
					"For a project with several people. The same, and also changes to the packages that the project uses.",
				answer: "team",
			},
			{
				label: "Enterprise",
				about: "You approve every change.",
				answer: "enterprise",
			},
			{
				label: "Sandbox",
				about: "For experiments you can throw away. Asks as Personal does.",
				answer: "sandbox",
			},
		],
		value: ({ securityProfile }) => `Profile ${securityProfile}`,
		example: "Only one of the profiles fits.",
	},
	{
		setting: "team",
		label: "Team",
		about: "The set of agents that work on your project.",
		value: ({ team }) => printable(team),
		example: "Type the name of a team, such as fullstack-typescript.",
	},
	{
		setting: "show-costs",
		label: "Show costs",
		about: "Whether each ticket says what its work has cost so far.",
		picks: yesOrNo(
			{
				label: "Show them on the ticket and its pull request",
				about: "Everybody who can see those can read it.",
			},
			{
				label: "Keep them in the factory's own records",
				about: "Nothing about costs appears on a ticket.",
			},
		),
		value: ({ showCosts }) =>
			showCosts
				? "On each ticket and its pull request"
				: "Only in the factory's own records",
		example: "Only yes or no fits.",
	},
];

const describe = (config: ProjectConfig) =>
	rows.map(({ label, value }) => `${label.padEnd(15)}${value(config)}`);

/** Has the person pick one choice to change. Enter alone uses all of them. */
const pickRow = (walk: Walk, config: ProjectConfig) =>
	walk.choose<Row | undefined>(
		"Do these choices fit? To change one, move to it and press Enter.",
		[
			{
				label: "Use these choices, and go on",
				about:
					"You can change them at any time later. Start this guide again for that.",
				does: undefined,
			},
			...describe(config).map((label, index) => ({
				label,
				...(rows[index] && { about: rows[index].about }),
				does: rows[index],
			})),
		],
	);

/** Asks for one choice, until the answer fits or the person keeps it. */
function change(
	walk: Walk,
	{ setting, label, example, advice, picks }: Question,
	config: ProjectConfig,
	check: (config: ProjectConfig) => void,
) {
	if (advice) walk.say(advice);
	return askChoices(
		config,
		async (asked) => {
			// It ends with what holds now, in square brackets.
			const [, question = asked, now = "none"] =
				/^(.*?)(?:, or none)? \[(.*)\]: $/s.exec(asked) ?? [];
			if (picks)
				return walk.choose(
					`${label}: which one do you want?`,
					picks.map(({ answer, ...pick }) => ({
						...pick,
						...(answer === now && { label: `${pick.label} (as it is now)` }),
						does: answer,
					})),
					now,
				);
			const answer = await walk.ask(
				`${label}. ${question}`,
				`${now === "none" ? "There is none" : `It is ${now}`} now. Press only Enter to keep that. ${example}`,
			);
			// People write an amount with the sign.
			return answer.trim().replace(/^\$\s*/, "");
		},
		(problem) =>
			walk.warn(
				// This names a place in a file that nobody has seen yet.
				problem.startsWith("Invalid project configuration")
					? `That does not fit here. ${example}`
					: problem,
			),
		check,
		[setting],
	);
}

export async function settleChoices(
	walk: Walk,
	project: Project,
	choices: Choices,
	factoryRoot: string,
) {
	for (;;) {
		const isOwn = choices.isOwn();
		if (isOwn) walk.show(describe(choices.config).join("\n"));
		const merging = previewMerging({
			config: choices.config,
			projectRoot: project.root,
			targetBranch: project.branch,
		});
		if (merging) {
			walk.show(renderMerging(merging));
		}
		const { budgets } = choices.config;
		if (!budgets.maxCostPerTicket)
			walk.warn("Without a ticket limit, one ticket could cost a lot.");
		if (!budgets.maxWeeklyAiCost && !budgets.maxMonthlyAiCost)
			walk.warn(
				"Without a weekly or monthly limit, many tickets together could cost a lot.",
			);
		if (isOwn) {
			walk.say(
				`You wrote ${configPath} yourself. Edit it to change this. What each limit is called there, and when it starts again:`,
			);
			const { repository } = readCompatibility(factoryRoot);
			walk.show(
				`https://github.com/${repository}/blob/main/docs/configuration.md#limit-spending`,
			);
			const answer = await walk.choose("Do these choices fit?", [
				{ label: "Go on with what the file says", does: "go on" },
				{
					label: "I have edited the file. Read it again",
					about: "I show the choices once more after that.",
					does: "again",
				},
			]);
			if (answer === "go on") return;
			choices.reload();
			continue;
		}
		const row = await pickRow(walk, choices.config);
		if (!row) return;
		const check = (config: ProjectConfig) => {
			resolveProjectTeam(factoryRoot, project.root, config);
			const target = mergeTarget(config);
			if (target !== undefined && target !== project.branch)
				throw Error(
					`Only ${project.branch} works here, because it is your default branch.`,
				);
		};
		// Each answer is kept at once, in case somebody stops at the next question.
		choices.replace(await change(walk, row, choices.config, check));
		const followUp = row.followUp?.(choices.config, project.branch);
		if (followUp)
			choices.replace(await change(walk, followUp, choices.config, check));
		walk.say("These are your choices now:");
	}
}
