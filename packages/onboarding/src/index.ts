import { stringify } from "yaml";
import {
	type ProjectConfig,
	parseProjectConfig,
} from "../../config/src/index.js";
import {
	detectableTechnologies,
	discoverRepository,
	unreadableManifest,
} from "../../discovery/src/index.js";
import { configPath, readProjectFile } from "../../installation/src/index.js";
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
			"Autonomy level (1 plans only, 2 also implements, 3 also reviews)",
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
	"max-monthly-ai-cost": {
		question: "Most to spend on AI in a month, in dollars",
		path: ["budgets", "maxMonthlyAiCost"],
		parse: Number,
		optional: true,
	},
	"provider-secret": {
		question:
			"Name of the GitHub Actions secret that holds the provider credential (never the credential itself)",
		path: ["credentials", "providerSecret"],
		optional: true,
	},
	"engineering-app-id": {
		question: "ID of the GitHub App that publishes changes",
		path: ["identities", "engineering", "appId"],
		clear: ["identities", "engineering"],
		parse: Number,
		optional: true,
	},
	"review-app-id": {
		question: "ID of the other GitHub App, which publishes reviews",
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
} satisfies Record<string, Setting>;
export type SettingName = keyof typeof settings;
const entries = Object.entries(settings) as [SettingName, Setting][];

type Section = Record<string, unknown>;
const lookUp = (config: Section, path: string[]) =>
	path.reduce<unknown>(
		(section, key) => (section as Section | undefined)?.[key],
		config,
	);
/** Sets the value at a path, or removes it when the value is undefined. */
function put(config: Section, path: string[], value: unknown) {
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

/**
 * Asks for each choice in turn, showing the current one as the default. An
 * answer that `check` refuses is asked for again.
 */
export async function askChoices(
	base: ProjectConfig,
	ask: (question: string) => Promise<string>,
	tell: (message: string) => void,
	check: (config: ProjectConfig) => void = () => {},
): Promise<ProjectConfig> {
	let config = base;
	for (const [name, { question, path, optional, unset }] of entries) {
		for (;;) {
			const current = lookUp(config, path);
			const shown = Array.isArray(current)
				? current.join(", ")
				: typeof current === "boolean"
					? { true: "yes", false: "no" }[`${current}`]
					: current;
			const hint = optional ? ", or none" : "";
			const answer = await ask(
				`${question}${hint} [${shown ?? unset ?? "none"}]: `,
			);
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

/**
 * The choices setup starts from: the project's own configuration, or the
 * defaults without the specialists for technology the project does not use.
 */
export function proposeChoices(
	factoryRoot: string,
	projectRoot: string,
): ProjectConfig {
	const existing = readProjectFile(projectRoot, configPath);
	if (existing !== undefined) return parseProjectConfig(existing);
	const defaults = parseProjectConfig("{}");
	const { manifests, technologies, unknowns } = discoverRepository(projectRoot);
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
