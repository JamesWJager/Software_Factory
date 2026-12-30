import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
	loadProjectConfig,
	projectConfigJsonSchema,
} from "../../../packages/config/src/index.js";
import { discoverRepository } from "../../../packages/discovery/src/index.js";
import {
	applyInstallation,
	configPath,
	modes,
	planInstallation,
	renderPlan,
} from "../../../packages/installation/src/index.js";
import {
	askChoices,
	configure,
	proposeChoices,
	type SettingName,
	settings,
} from "../../../packages/onboarding/src/index.js";
import {
	approvalCategories,
	effectivePermissions,
} from "../../../packages/policy/src/index.js";
import {
	registry,
	resolveProjectTeam,
} from "../../../packages/registry/src/index.js";

const print = (value: unknown) => console.log(JSON.stringify(value, null, 2));

/** The factory revision this CLI was built from, wherever it is run. */
function factoryRoot() {
	let directory = dirname(fileURLToPath(import.meta.url));
	while (!existsSync(join(directory, "vendor/mattpocock/provenance.json"))) {
		const parent = dirname(directory);
		if (parent === directory) throw Error("Cannot find the factory registry");
		directory = parent;
	}
	return directory;
}

/** Known only for a Git checkout until releases carry their own revision. */
function factoryRevision() {
	return execFileSync("git", ["rev-parse", "HEAD"], {
		cwd: factoryRoot(),
		encoding: "utf8",
	}).trim();
}

const settingNames = Object.keys(settings) as SettingName[];
const text = { type: "string" } as const;
const flag = { type: "boolean" } as const;

/** The arguments `plan` and `setup` share, so both propose the same plan. */
function parseSetup(args: string[]) {
	const { values, positionals } = parseArgs({
		args,
		allowPositionals: true,
		allowNegative: true,
		options: {
			...(Object.fromEntries(settingNames.map((n) => [n, text])) as Record<
				SettingName,
				typeof text
			>),
			config: text,
			mode: text,
			approve: text,
			interactive: flag,
			json: flag,
		},
	});
	const root = positionals[0] ?? process.cwd();
	const base =
		values.config === undefined
			? proposeChoices(factoryRoot(), root)
			: loadProjectConfig(values.config);
	const answers = Object.fromEntries(
		settingNames.flatMap((name) => {
			const answer = values[name];
			return answer === undefined ? [] : [[name, answer]];
		}),
	);
	return { root, values, choices: configure(base, answers) };
}

function planSetup(
	projectRoot: string,
	choices: ReturnType<typeof loadProjectConfig>,
	expectedMode: string | undefined,
) {
	const input = {
		factoryRoot: factoryRoot(),
		factoryRevision: factoryRevision(),
		projectRoot,
		choices,
	};
	const plan = planInstallation(input);
	if (expectedMode !== undefined && expectedMode !== plan.mode)
		throw Error(
			`Mode ${JSON.stringify(expectedMode)} does not fit: this project is ${plan.mode} (one of ${modes.join(", ")})`,
		);
	return { input, plan };
}

/** Reads one line per question, so answers can also be piped in. */
function prompter() {
	const reader = createInterface({ input: process.stdin });
	const lines = reader[Symbol.asyncIterator]();
	return {
		ask: async (question: string) => {
			process.stdout.write(question);
			const line = await lines.next();
			if (line.done) throw Error("\nSetup stopped. Nothing was written.");
			return line.value;
		},
		close: () => reader.close(),
	};
}

const settingsUsage = settingNames.map((name) => `[--${name} <value>]`);

const commands: Record<
	string,
	{ usage: string; run: (args: string[]) => void | Promise<void> }
> = {
	validate: {
		usage: "validate",
		run: () => {
			const result = registry(process.cwd());
			console.log(
				`Validated ${result.agents.length} agents and ${result.skills} skills at ${result.revision}`,
			);
		},
	},
	list: {
		usage: "list",
		run: () =>
			console.log(
				registry(process.cwd())
					.agents.map((a) => a.name)
					.join("\n"),
			),
	},
	inspect: {
		usage: "inspect <agent-id>",
		run: ([id]) => {
			const member = registry(process.cwd()).agents.find((a) => a.id === id);
			if (!member) throw Error(`Unknown agent: ${id}`);
			print(member);
		},
	},
	"config-validate": {
		usage: "config-validate [path]",
		run: ([path]) => {
			loadProjectConfig(path ?? configPath);
			console.log("Validated project configuration");
		},
	},
	"config-schema": {
		usage: "config-schema",
		run: () => print(projectConfigJsonSchema()),
	},
	permissions: {
		usage: "permissions [path]",
		run: ([path]) => {
			const config = loadProjectConfig(path ?? configPath);
			print({
				securityProfile: config.securityProfile,
				autonomyLevel: config.autonomyLevel,
				permissions: effectivePermissions(config),
				humanApproval: approvalCategories(config),
			});
		},
	},
	team: {
		usage: "team [project]",
		run: ([project = process.cwd()]) =>
			print(
				resolveProjectTeam(
					factoryRoot(),
					project,
					loadProjectConfig(join(project, configPath)),
				),
			),
	},
	plan: {
		usage: `plan [project] [--config <file>] [--mode <mode>] [--json] ${settingsUsage.join(" ")}`,
		run: (args) => {
			const { root, values, choices } = parseSetup(args);
			const { plan } = planSetup(root, choices, values.mode);
			if (values.json) print(plan);
			else console.log(renderPlan(plan));
			if (plan.conflicts.length) process.exitCode = 2;
		},
	},
	setup: {
		usage:
			"setup [project] [--interactive] [--approve <digest>] [plan options]",
		run: async (args) => {
			const { root, values, choices: supplied } = parseSetup(args);
			const interactive =
				values.interactive ??
				(process.stdin.isTTY === true && values.approve === undefined);
			const person = interactive ? prompter() : undefined;
			try {
				const choices = person
					? await askChoices(supplied, person.ask, console.log)
					: supplied;
				const { input, plan } = planSetup(root, choices, values.mode);
				console.log(renderPlan(plan));
				if (plan.conflicts.length) {
					process.exitCode = 2;
					return;
				}
				const answer = await person?.ask(
					"\nType yes to write these files to the project: ",
				);
				const approval =
					answer?.trim().toLowerCase() === "yes" ? plan.digest : values.approve;
				if (approval === undefined) {
					console.log(
						`\nNothing was written. To apply this plan, run setup again with the same choices and --approve ${plan.digest}`,
					);
					process.exitCode = 3;
					return;
				}
				applyInstallation(input, approval);
				console.log(`\nInstalled the factory files in ${root}`);
			} finally {
				person?.close();
			}
		},
	},
	discover: {
		usage: "discover [path]",
		run: ([path]) => print(discoverRepository(path ?? process.cwd())),
	},
};

try {
	const [name = "", ...args] = process.argv.slice(2);
	const command = Object.hasOwn(commands, name) ? commands[name] : undefined;
	if (!command)
		throw Error(
			`Usage: ${Object.values(commands)
				.map((c) => c.usage)
				.join(" | ")}`,
		);
	await command.run(args);
} catch (error) {
	console.error(error instanceof Error ? error.message : String(error));
	process.exitCode = 1;
}
