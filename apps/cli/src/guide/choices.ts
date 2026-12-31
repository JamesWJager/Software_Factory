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
	settingNames,
} from "../../../../packages/onboarding/src/index.js";
import { resolveProjectTeam } from "../../../../packages/registry/src/index.js";
import type { Project } from "./project.js";
import type { Walk } from "./walk.js";

type Answers = Partial<Record<SettingName, string>>;

/** The guide asks for these at the App or key they belong to. */
const askedLater: SettingName[] = [
	"provider-secret",
	"engineering-app-id",
	"review-app-id",
];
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
				walk.say(
					`You wrote ${configPath} yourself, so I leave it to you. Please make sure it says this:`,
				);
				walk.show(linesFor(next, names));
				return { text: "It does not say that yet." };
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
	amount === undefined ? "no limit" : `at most $${amount}`;
const names = (list: string[] | undefined, none: string) =>
	list?.length ? printable(list.join(", ")) : none;

export function describeChoices(config: ProjectConfig) {
	const { budgets, checks, disabledAgents, pullRequests } = config;
	const rows = [
		[
			"What it does",
			`${levels[config.autonomyLevel]} (level ${config.autonomyLevel})`,
		],
		[
			"AI spending",
			`${dollars(budgets.maxCostPerTicket)} for a ticket, ${dollars(budgets.maxMonthlyAiCost)} in a month`,
		],
		["Attempts", `${budgets.maxAttempts}, then a person takes over`],
		[
			"Specialists",
			disabledAgents?.length ? `All but ${names(disabledAgents, "")}` : "All",
		],
		[
			"Your checks",
			names(checks?.workflows, "It looks for results once an hour"),
		],
		[
			"Merging",
			pullRequests?.requireUpToDate
				? "Only pull requests that are up to date"
				: "Also pull requests that are a little behind",
		],
		["Security", `Profile ${config.securityProfile}`],
	];
	return rows
		.map(([name = "", value = ""]) => `${name.padEnd(14)}${value}`)
		.join("\n");
}

export async function settleChoices(
	walk: Walk,
	project: Project,
	choices: Choices,
	factoryRoot: string,
) {
	for (;;) {
		walk.show(describeChoices(choices.config));
		walk.say();
		const { budgets } = choices.config;
		if (!budgets.maxCostPerTicket || !budgets.maxMonthlyAiCost)
			walk.warn("Without a spending limit, one ticket could cost a lot.");
		if (choices.isOwn()) {
			walk.say(`You wrote ${configPath} yourself. Edit it to change this.`);
			const answer = await walk.ask(
				"Press Enter to go on, or type again after you edited it:",
			);
			if (!answer.trim()) return;
			choices.reload();
			continue;
		}
		const answer = await walk.ask(
			"Press Enter to use these choices, or type change:",
		);
		if (!answer.trim()) return;
		if (!/^change$/i.test(answer.trim())) {
			walk.warn("Please press Enter or type change.");
			continue;
		}
		walk.say(
			"One question at a time. Enter keeps what is in the square brackets.",
		);
		const next = await askChoices(
			choices.config,
			walk.ask,
			walk.warn,
			(config) => {
				resolveProjectTeam(factoryRoot, project.root, config);
			},
			settingNames.filter((name) => !askedLater.includes(name)),
		);
		choices.replace(next);
	}
}
