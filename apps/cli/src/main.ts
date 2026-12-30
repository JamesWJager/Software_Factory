import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
	loadProjectConfig,
	projectConfigJsonSchema,
} from "../../../packages/config/src/index.js";
import { discoverRepository } from "../../../packages/discovery/src/index.js";
import {
	configPath,
	planInstallation,
	renderPlan,
} from "../../../packages/installation/src/index.js";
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

const commands: Record<
	string,
	{ usage: string; run: (args: string[]) => void }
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
		usage: "plan [project] [--config <file>] [--json]",
		run: (args) => {
			const { values, positionals } = parseArgs({
				args,
				allowPositionals: true,
				options: { config: { type: "string" }, json: { type: "boolean" } },
			});
			const plan = planInstallation({
				factoryRoot: factoryRoot(),
				factoryRevision: factoryRevision(),
				projectRoot: positionals[0] ?? process.cwd(),
				...(values.config !== undefined && {
					choices: loadProjectConfig(values.config),
				}),
			});
			if (values.json) print(plan);
			else console.log(renderPlan(plan));
			if (plan.conflicts.length) process.exitCode = 2;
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
	command.run(args);
} catch (error) {
	console.error(error instanceof Error ? error.message : String(error));
	process.exitCode = 1;
}
