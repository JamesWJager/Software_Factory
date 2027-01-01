import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { stringify } from "yaml";
import {
	type ProjectConfig,
	parseProjectConfig,
} from "../../../../packages/config/src/index.js";
import { printable } from "../../../../packages/contracts/src/index.js";
import {
	configPath,
	hasOwnConfig,
	readProjectFile,
} from "../../../../packages/installation/src/index.js";
import {
	askChoices,
	configure,
	linesFor,
	proposeChoices,
	type SettingName,
} from "../../../../packages/onboarding/src/index.js";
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
};
const dollars = (amount: number | undefined) =>
	amount === undefined ? "No limit" : `$${amount}`;
const names = (list: string[] | undefined, none: string) =>
	list?.length ? printable(list.join(", ")) : none;

type Row = {
	setting: SettingName;
	label: string;
	value: (config: ProjectConfig) => string;
	/** What an answer looks like, for somebody whose answer did not fit. */
	example: string;
};
/** Everything that step 1 settles, in the order the overview numbers it. */
const rows: Row[] = [
	{
		setting: "autonomy-level",
		label: "What it does",
		value: ({ autonomyLevel: level }) => `${levels[level]} (level ${level})`,
		example: "Type 1, 2 or 3.",
	},
	{
		setting: "max-cost-per-ticket",
		label: "Ticket limit",
		value: ({ budgets }) =>
			`${dollars(budgets.maxCostPerTicket)} of AI for one ticket`,
		example: "Type an amount in dollars, such as 5, or none.",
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
			const number = isNumbered ? `${index + 1}. ` : "";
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
	{ setting, label, example }: Row,
	config: ProjectConfig,
	check: (config: ProjectConfig) => void,
) {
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
		const { budgets } = choices.config;
		if (!budgets.maxCostPerTicket || !budgets.maxMonthlyAiCost)
			walk.warn("Without a spending limit, one ticket could cost a lot.");
		if (isOwn) {
			walk.say(`You wrote ${configPath} yourself. Edit it to change this.`);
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
		const next = await change(walk, row, choices.config, (config) => {
			resolveProjectTeam(factoryRoot, project.root, config);
		});
		choices.replace(next);
		walk.say();
		walk.say("These are your choices now:");
	}
}
