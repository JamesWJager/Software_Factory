import { parse, stringify } from "yaml";
import { z } from "zod";
import {
	defaultWeekStart,
	type ProjectConfig,
	parseProjectConfig,
} from "../../config/src/index.js";
import { printable } from "../../contracts/src/index.js";
import {
	detectableTechnologies,
	discoverRepository,
	unreadableManifest,
} from "../../discovery/src/index.js";
import { workflowPath } from "../../distribution/src/index.js";
import { configPath, readProjectFile } from "../../installation/src/index.js";
import { coversMerging } from "../../policy/src/index.js";
import { resolveProjectTeam } from "../../registry/src/index.js";

type Setting = {
	question: string;
	/** Where the answer goes in the project configuration. */
	path: string[];
	/** What clearing the answer removes, when that is more than the value. */
	clear?: string[];
	/** Turns the text of an answer into a value. Validation comes afterwards. */
	parse?: (answer: string) => unknown;
	optional?: true;
	/** What holds while nobody chose, if that is more than nothing. */
	unset?: string;
	/** Whether the other choices leave anything to ask here. */
	isOpen?: (config: ProjectConfig) => boolean;
};
const list = (answer: string) =>
	answer
		.split(",")
		.map((item) => item.trim())
		.filter(Boolean);

const yesOrNo = (answer: string) =>
	({ yes: true, no: false })[answer.toLowerCase()] ?? answer;

/** Every choice setup offers. Prompts and command-line flags both use these. */
export const settings = {
	team: { question: "Team", path: ["team"] },
	"security-profile": {
		question: "Security profile (sandbox, personal, team or enterprise)",
		path: ["securityProfile"],
	},
	"autonomy-level": {
		question:
			"Autonomy level (1 plans only, 2 also implements, 3 also reviews, 4 also shows the order of merges)",
		path: ["autonomyLevel"],
		parse: Number,
	},
	"disabled-agents": {
		question: "Specialists to leave out, separated by commas",
		path: ["disabledAgents"],
		parse: list,
		optional: true,
	},
	"max-attempts": {
		question: "Unsuccessful attempts before a person takes over",
		path: ["budgets", "maxAttempts"],
		parse: Number,
	},
	"max-cost-per-ticket": {
		question: "Most to spend on AI for one ticket, in dollars",
		path: ["budgets", "maxCostPerTicket"],
		parse: Number,
		optional: true,
	},
	"pause-at-daily-ai-cost": {
		question:
			"Pause the agents when they cost this much within 24 hours, in dollars. You end the pause by closing the issue it opens",
		path: ["breakers", "dailyAiCost"],
		parse: Number,
		optional: true,
	},
	"max-weekly-ai-cost": {
		question: "Most to spend on AI in a week, in dollars",
		path: ["budgets", "maxWeeklyAiCost"],
		parse: Number,
		optional: true,
	},
	"week-starts-on": {
		question: "Day on which the weekly limit starts again, at 00:00 UTC",
		path: ["budgets", "weekStartsOn"],
		parse: (answer) => answer.toLowerCase(),
		unset: defaultWeekStart,
	},
	"max-monthly-ai-cost": {
		question: "Most to spend on AI in a month, in dollars",
		path: ["budgets", "maxMonthlyAiCost"],
		parse: Number,
		optional: true,
	},
	"show-costs": {
		question:
			"Say on each ticket and its pull request what the work has cost so far? Everybody who can see them can read it (yes or no)",
		path: ["showCosts"],
		parse: yesOrNo,
	},
	"provider-secret": {
		question:
			"Name of the GitHub Actions secret that holds the provider credential (never the credential itself)",
		path: ["credentials", "providerSecret"],
		optional: true,
	},
	"engineering-app-id": {
		question:
			"App ID of the engineering App on GitHub, for the agents that write code",
		path: ["identities", "engineering", "appId"],
		clear: ["identities", "engineering"],
		parse: Number,
		optional: true,
	},
	"review-app-id": {
		question:
			"App ID of the review App on GitHub, for the agents that review code. It has to be another App",
		path: ["identities", "review", "appId"],
		clear: ["identities", "review"],
		parse: Number,
		optional: true,
	},
	"require-up-to-date": {
		question:
			"Must a pull request contain the latest default branch before a merge? Yes finds changes that only break together before they are merged, but each merge makes the next pull request go through its checks, paid reviews and approval again. With no, the factory finds them after the merge (yes or no)",
		path: ["pullRequests", "requireUpToDate"],
		parse: yesOrNo,
		unset: "no",
	},
	"merge-into": {
		question:
			"Branch into which the factory may merge its own pull requests by itself, without asking you each time. Only at level 4, and only the default branch works. Without it, people merge",
		path: ["pullRequests", "mergeInto"],
		optional: true,
		isOpen: coversMerging,
	},
	"ci-workflows": {
		question:
			"Names of the CI workflows whose end the factory waits for, separated by commas. Without them it looks once an hour",
		path: ["checks", "workflows"],
		parse: list,
		optional: true,
	},
} satisfies Record<string, Setting>;
export type SettingName = keyof typeof settings;
const entries = Object.entries(settings) as [SettingName, Setting][];
export const settingNames = entries.map(([name]) => name);

type Section = Record<string, unknown>;
const lookUp = (config: Section, path: string[]) =>
	path.reduce<unknown>(
		(section, key) => (section as Section | undefined)?.[key],
		config,
	);
/** Sets the value at a path, or removes it when the value is undefined. */
function put(config: Section, path: string[], value: unknown) {
	// Clearing what nobody chose must not leave an empty section behind.
	if (value === undefined && lookUp(config, path) === undefined) return;
	const key = path.at(-1) ?? "";
	const section = path.slice(0, -1).reduce<Section>((parent, name) => {
		parent[name] ??= {};
		return parent[name] as Section;
	}, config);
	if (value === undefined) delete section[key];
	else section[key] = value;
}

/**
 * Applies answers to a configuration. A blank answer keeps the current choice
 * and "none" clears an optional one. The result passes the same validation as a
 * hand-written file, so an error never repeats what was typed.
 */
export function configure(
	base: ProjectConfig,
	answers: Partial<Record<SettingName, string>>,
): ProjectConfig {
	const next = structuredClone(base) as Section;
	for (const [name, setting] of entries) {
		const answer = answers[name]?.trim();
		if (!answer) continue;
		const { parse = String, optional, path, clear = path } = setting;
		if (optional && answer.toLowerCase() === "none")
			put(next, clear, undefined);
		else put(next, path, parse(answer));
	}
	return parseProjectConfig(stringify(next));
}

/** The lines of a configuration that hold only these choices. */
export function linesFor(config: ProjectConfig, names: SettingName[]) {
	const lines: Section = {};
	for (const name of names) {
		const { path }: Setting = settings[name];
		put(lines, path, lookUp(config, path));
	}
	return stringify(lines).trimEnd();
}

/**
 * Asks for each choice in turn, showing the current one as the default. An
 * answer that `check` refuses is asked for again.
 */
export async function askChoices(
	base: ProjectConfig,
	/** Gets the whole question, and its parts for whoever shows them another way. */
	ask: (
		line: string,
		parts: { question: string; now: string },
	) => Promise<string>,
	tell: (message: string) => void,
	check: (config: ProjectConfig) => void = () => {},
	/** Leaves out the questions somebody else asks. */
	names: readonly SettingName[] = settingNames,
): Promise<ProjectConfig> {
	let config = base;
	for (const [name, setting] of entries) {
		const { question, path, optional, unset, isOpen } = setting;
		if (!names.includes(name) || isOpen?.(config) === false) continue;
		for (;;) {
			const current = lookUp(config, path);
			const shown = Array.isArray(current)
				? printable(current.join(", "))
				: typeof current === "boolean"
					? { true: "yes", false: "no" }[`${current}`]
					: current;
			const hint = optional ? ", or none" : "";
			const now = String(shown ?? unset ?? "none");
			const answer = await ask(`${question}${hint} [${now}]: `, {
				question,
				now,
			});
			try {
				const next = configure(config, { [name]: answer });
				check(next);
				config = next;
				break;
			} catch (error) {
				tell(error instanceof Error ? error.message : String(error));
			}
		}
	}
	return config;
}

const named = z.object({ name: z.string().trim().min(1).max(200) });
const triggers = z.union([
	z.string().transform((event) => [event]),
	z.array(z.string()),
	z.record(z.string(), z.unknown()).transform(Object.keys),
]);

/** Names of the project's workflows that check a push or a pull request. */
function checkingWorkflows(root: string, files: string[]) {
	const names = files.flatMap((path) => {
		if (!path.startsWith(".github/") || path === workflowPath) return [];
		try {
			const workflow: unknown = parse(readProjectFile(root, path) ?? "");
			const { name } = named.parse(workflow);
			const { on } = z.object({ on: triggers }).parse(workflow);
			const checks = on.some((e) => e === "push" || e === "pull_request");
			// An answer with a comma would be read as two names.
			return checks && !name.includes(",") ? [name] : [];
		} catch {
			// One without a name, or that nobody can read, is left to the owner.
			return [];
		}
	});
	return [...new Set(names)].slice(0, 50);
}

/**
 * The choices setup starts from: the project's own configuration, or the
 * defaults with what the project's files suggest. It leaves out specialists for
 * technology the project does not use, and waits for the project's own checks.
 */
export function proposeChoices(
	factoryRoot: string,
	projectRoot: string,
): ProjectConfig {
	const existing = readProjectFile(projectRoot, configPath);
	if (existing !== undefined) return parseProjectConfig(existing);
	const { manifests, technologies, unknowns, ciWorkflows } =
		discoverRepository(projectRoot);
	const workflows = checkingWorkflows(projectRoot, ciWorkflows);
	const defaults = {
		...parseProjectConfig("{}"),
		...(workflows.length && { checks: { workflows } }),
	};
	const unreadable = unknowns.some(
		({ reason }) => reason === unreadableManifest,
	);
	if (!manifests.length || unreadable) return defaults;
	const found = new Set(technologies.map((technology) => technology.name));
	const unused = resolveProjectTeam(factoryRoot, projectRoot, defaults)
		.agents.map((agent) => agent.id)
		.filter((id) => detectableTechnologies.includes(id) && !found.has(id));
	return unused.length ? { ...defaults, disabledAgents: unused } : defaults;
}
