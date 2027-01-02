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
const dollars = (amount: number | undefined) =>
	amount === undefined ? "No limit" : `$${amount}`;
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

type Question = {
	setting: SettingName;
	label: string;
	/** What an answer looks like, for somebody whose answer did not fit. */
	example: string;
	/** What somebody has to know before they can answer. */
	advice?: string;
};
type Row = Question & {
	value: (config: ProjectConfig) => string;
	/** What else there is to settle after the answer. */
	followUp?: (config: ProjectConfig, branch: string) => Question | undefined;
};
const automaticMerges = (branch: string): Question => ({
	setting: "merge-into",
	label: "Automatic merges",
	example: `Type ${branch} to let the factory merge, or none to merge yourself.`,
	advice: `Level 4 alone merges nothing. This question decides whether the factory also merges its own pull requests by itself. If you allow it, nobody asks you before each merge. It merges one at a time, once the checks and reviews have passed, and looks at the result before it goes on. If one conflicts with other merged work, an agent settles that, which costs another run and new reviews within your limits. What needs a person's approval still waits for yours. Type ${branch} to allow it, or none to merge yourself.`,
});
const weekStart: Question = {
	setting: "week-starts-on",
	label: "Week start",
	example: "Type a day, such as monday.",
	advice:
		"If you use a Claude subscription, take the day on which Claude's own weekly limit starts again. Claude shows it under Settings > Usage. The factory always starts at 00:00 UTC, so the two can be a day or a little more apart. With a subscription, the dollars here are estimates of what the work would cost with an API key. They do not say how much of your plan is used.",
};
/** Everything that step 1 settles, in the order the overview numbers it. */
const rows: Row[] = [
	{
		setting: "autonomy-level",
		label: "What it does",
		value: (config) => `${doings(config)} (level ${config.autonomyLevel})`,
		example: "Type 1, 2, 3 or 4.",
		followUp: (config, branch) =>
			coversMerging(config) ? automaticMerges(branch) : undefined,
	},
	{
		setting: "max-cost-per-ticket",
		label: "Ticket limit",
		value: ({ budgets }) =>
			`${dollars(budgets.maxCostPerTicket)} of AI for one ticket`,
		example: "Type an amount in dollars, such as 5, or none.",
	},
	{
		setting: "pause-at-daily-ai-cost",
		label: "Daily pause",
		value: ({ breakers: { dailyAiCost } }) =>
			dailyAiCost === undefined
				? "None"
				: `At ${dollars(dailyAiCost)} of AI in 24 hours, until you end it`,
		example: "Type an amount in dollars, such as 10, or none.",
	},
	{
		setting: "max-weekly-ai-cost",
		label: "Weekly limit",
		value: ({ budgets }) =>
			budgets.maxWeeklyAiCost === undefined
				? "No limit"
				: `${dollars(budgets.maxWeeklyAiCost)} of AI in a week, ${weekOf(budgets)}`,
		example: "Type an amount in dollars, such as 15, or none.",
		followUp: ({ budgets }) =>
			budgets.maxWeeklyAiCost === undefined ? undefined : weekStart,
	},
	{
		setting: "max-monthly-ai-cost",
		label: "Monthly limit",
		value: ({ budgets }) =>
			`${dollars(budgets.maxMonthlyAiCost)} of AI in a month`,
		example: "Type an amount in dollars, such as 50, or none.",
	},
	{
		setting: "max-attempts",
		label: "Attempts",
		value: ({ budgets }) => `${budgets.maxAttempts}, then a person takes over`,
		example: "Type a whole number, such as 3.",
	},
	{
		setting: "disabled-agents",
		label: "Left out",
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
		value: ({ checks }) =>
			names(checks?.workflows, "It looks for results once an hour"),
		example:
			"Type the names of your workflows with commas between them, such as CI, Lint, or none.",
	},
	{
		setting: "require-up-to-date",
		label: "Merging",
		value: ({ pullRequests }) =>
			pullRequests?.requireUpToDate
				? "Only pull requests that are up to date"
				: "Also pull requests that are a little behind",
		example: "Type yes or no.",
	},
	{
		setting: "security-profile",
		label: "Security",
		value: ({ securityProfile }) => `Profile ${securityProfile}`,
		example: "Type sandbox, personal, team or enterprise.",
	},
	{
		setting: "team",
		label: "Team",
		value: ({ team }) => printable(team),
		example: "Type the name of a team, such as fullstack-typescript.",
	},
	{
		setting: "show-costs",
		label: "Show costs",
		value: ({ showCosts }) =>
			showCosts
				? "On each ticket and its pull request"
				: "Only in the factory's own records",
		example: "Type yes or no.",
	},
];
const monthly = rows.findIndex((row) => row.setting === "max-monthly-ai-cost");

const describe = (config: ProjectConfig, isNumbered: boolean) =>
	rows
		.map(({ label, value }, index) => {
			const number = isNumbered ? `${String(index + 1).padStart(2)}. ` : "";
			return `${number}${label.padEnd(15)}${value(config)}`;
		})
		.join("\n");

/** Has the person pick one choice by its number. Enter picks none. */
async function pickRow(walk: Walk): Promise<Row | undefined> {
	for (;;) {
		const answer = await walk.ask(
			"Press Enter to use these choices, or type the number of one to change it:",
		);
		const typed = answer.trim();
		if (!typed) return undefined;
		const row = /^\d+$/.test(typed) ? rows[Number(typed) - 1] : undefined;
		if (row) return row;
		walk.warn(
			`Please type only a number from 1 to ${rows.length}. I ask for the new value after that. To change the monthly limit, for example, type ${monthly + 1}.`,
		);
	}
}

/** Asks for one choice, until the answer fits or the person keeps it. */
function change(
	walk: Walk,
	{ setting, label, example, advice }: Question,
	config: ProjectConfig,
	check: (config: ProjectConfig) => void,
) {
	if (advice) walk.say(advice);
	walk.say("Press Enter to keep what is in the square brackets.");
	return askChoices(
		config,
		async (question) => {
			const answer = await walk.ask(`${label}. ${question}`);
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
		walk.show(describe(choices.config, !isOwn));
		walk.say();
		const merging = previewMerging({
			config: choices.config,
			projectRoot: project.root,
			targetBranch: project.branch,
		});
		if (merging) {
			walk.show(renderMerging(merging));
			walk.say();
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
			const isEdited = await walk.orType(
				"Press Enter to go on, or type again after you edited it:",
				"again",
			);
			if (!isEdited) return;
			choices.reload();
			continue;
		}
		const row = await pickRow(walk);
		if (!row) return;
		const check = (config: ProjectConfig) => {
			resolveProjectTeam(factoryRoot, project.root, config);
			const target = mergeTarget(config);
			if (target !== undefined && target !== project.branch)
				throw Error(
					`Only ${project.branch} works here, because it is your default branch. Type ${project.branch} or none.`,
				);
		};
		// Each answer is kept at once, in case somebody stops at the next question.
		choices.replace(await change(walk, row, choices.config, check));
		const followUp = row.followUp?.(choices.config, project.branch);
		if (followUp)
			choices.replace(await change(walk, followUp, choices.config, check));
		walk.say();
		walk.say("These are your choices now:");
	}
}
