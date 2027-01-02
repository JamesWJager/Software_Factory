import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { createClient } from "../../../adapters/github/src/client.js";
import { fetchTransport } from "../../../adapters/github/src/http.js";
import {
	provision,
	readResources,
} from "../../../adapters/github/src/provisioning.js";
import {
	loadProjectConfig,
	type ProjectConfig,
	projectConfigJsonSchema,
} from "../../../packages/config/src/index.js";
import { printable } from "../../../packages/contracts/src/index.js";
import { discoverRepository } from "../../../packages/discovery/src/index.js";
import { workflowPath } from "../../../packages/distribution/src/index.js";
import {
	applyInstallation,
	changesOf,
	configPath,
	diagnose,
	hasOwnConfig,
	manifestPath,
	modes,
	planInstallation,
	planProvisioning,
	planRemoval,
	previewMerging,
	removeInstallation,
	renderMerging,
	renderPlan,
	renderProject,
	renderProvisioning,
	renderRemoval,
	verifyRuntime,
} from "../../../packages/installation/src/index.js";
import {
	askChoices,
	configure,
	proposeChoices,
	type SettingName,
	settingNames,
} from "../../../packages/onboarding/src/index.js";
import {
	approvalCategories,
	coversMerging,
	effectivePermissions,
} from "../../../packages/policy/src/index.js";
import {
	findFactoryRoot,
	registry,
	resolveProjectTeam,
} from "../../../packages/registry/src/index.js";
import { Secret } from "../../../packages/secrets/src/index.js";
import { simulate } from "../../../packages/simulation/src/index.js";
import { guide } from "./guide/index.js";
import { machine } from "./guide/machine.js";
import { gitIn, repositoryOf, requireUnchanged } from "./guide/project.js";
import { Stopped } from "./guide/terminal.js";
import { createWalk } from "./guide/walk.js";
import {
	applyUpgrade,
	planUpgrade,
	type UpgradeInput,
	type UpgradePlan,
} from "./upgrade/plan.js";
import { renderLines, renderUpgrade } from "./upgrade/render.js";
import { findMove, requirePublished } from "./upgrade/versions.js";

const print = (value: unknown) => console.log(JSON.stringify(value, null, 2));

const factoryRoot = () =>
	findFactoryRoot(dirname(fileURLToPath(import.meta.url)));

/** Known only for a Git checkout until releases carry their own revision. */
function factoryRevision() {
	return execFileSync("git", ["rev-parse", "HEAD"], {
		cwd: factoryRoot(),
		encoding: "utf8",
	}).trim();
}

/** Untrusted: whatever uses the value has to validate it. */
function readJson(path: string) {
	try {
		return JSON.parse(readFileSync(path, "utf8"));
	} catch {
		throw Error(`Cannot read ${path} as JSON`);
	}
}

const text = { type: "string" } as const;
const flag = { type: "boolean" } as const;

const settingOptions = Object.fromEntries(
	settingNames.map((name) => [name, text]),
) as Record<SettingName, typeof text>;
/** The options `plan` and `setup` share, so both propose the same plan. */
const planOptions = { ...settingOptions, config: text, mode: text };

function chosen(
	projectRoot: string,
	values: Partial<Record<SettingName | "config", string>>,
) {
	const base =
		values.config === undefined
			? proposeChoices(factoryRoot(), projectRoot)
			: loadProjectConfig(values.config);
	return configure(base, values);
}

function planSetup(
	projectRoot: string,
	choices: ProjectConfig,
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

/** Says what level 4 depends on, when somebody chose it. */
function showMerging(input: Parameters<typeof previewMerging>[0]) {
	const merging = previewMerging(input);
	if (merging) console.log(`\n${renderMerging(merging)}`);
}

/** Reads one line per question, so answers can also be piped in. */
function prompter() {
	const reader = createInterface({ input: process.stdin });
	const lines = reader[Symbol.asyncIterator]();
	return {
		ask: async (question: string) => {
			process.stdout.write(question);
			const line = await lines.next();
			if (line.done) throw Error("\nStopped. Nothing was written.");
			return line.value;
		},
		close: () => reader.close(),
	};
}

const thisVersion = () => {
	const root = factoryRoot();
	return { root, revision: factoryRevision(), git: gitIn(machine, root) };
};

/** What an upgrade goes by: this version, and the project's own folder. */
async function upgradeInput(projectRoot: string): Promise<UpgradeInput> {
	const factory = thisVersion();
	await requireUnchanged(factory.git, factory.root);
	await requirePublished(factory);
	const { run } = gitIn(machine, projectRoot);
	const remote = await run("config", "--get", "remote.origin.url");
	const published = await run("show", `origin/HEAD:./${workflowPath}`);
	return {
		factory,
		projectRoot,
		repository: repositoryOf(remote.stdout),
		published: published.code === 0 ? published.stdout : undefined,
	};
}

async function upgrade(
	input: UpgradeInput,
	{ isInteractive, approval }: { isInteractive: boolean; approval?: string },
) {
	const plan = await planUpgrade(input);
	console.log(renderUpgrade(plan));
	if (plan.conflicts.length) {
		process.exitCode = 2;
		return;
	}
	const write = async (digest: string) => {
		await applyUpgrade(input, digest);
		console.log(
			`\nThe files are written in ${input.projectRoot}. ${plan.steps.length ? "Go on with step 1 above." : "Commit them like any other change."}`,
		);
	};
	if (approval !== undefined) return write(approval);
	if (!plan.isNeeded) return;
	if (!isInteractive) {
		console.log(
			`\nPlan ${plan.digest}\nNothing was written. To write these files, run upgrade again with --approve ${plan.digest}`,
		);
		process.exitCode = 3;
		return;
	}
	if (await approveUpgrade(plan)) return write(plan.digest);
	console.log("\nNothing was written.");
	process.exitCode = 3;
}

/** Asks for the one yes. A person at a terminal gets the same list as in the guide. */
async function approveUpgrade(plan: UpgradePlan) {
	const question =
		"Should I write these files to your project now? Nothing goes to GitHub yet.";
	const details = () => renderLines(plan);
	if (process.stdin.isTTY && process.stdout.isTTY) {
		const { createTerminal } = await import("./guide/screen.js");
		return createWalk(createTerminal(), machine)
			.approve(question, {
				yes: "write them. After that, I follow the steps above",
				no: "write nothing",
				details,
			})
			.catch((error) => {
				if (!(error instanceof Stopped)) throw error;
				return false;
			});
	}
	const { ask, close } = prompter();
	try {
		for (;;) {
			const answer = (
				await ask(
					`\n${question} Type yes or no, or show to see every changed line: `,
				)
			)
				.trim()
				.toLowerCase();
			if (answer === "show") console.log(`\n${details()}`);
			else if (["yes", "no"].includes(answer)) return answer === "yes";
		}
	} finally {
		close();
	}
}

function apply(input: Parameters<typeof applyInstallation>[0], digest: string) {
	applyInstallation(input, digest);
	console.log(`\nInstalled the factory files in ${input.projectRoot}`);
}

async function setupWithPerson(
	root: string,
	supplied: ProjectConfig,
	expectedMode: string | undefined,
) {
	const { ask, close } = prompter();
	try {
		const proposed = planSetup(root, supplied, expectedMode);
		console.log(`${renderProject(proposed.plan)}\n`);
		const own = hasOwnConfig(root);
		if (own)
			console.log(
				`This project already has its choices. Edit ${configPath} to change them.\n`,
			);
		const choices = own
			? supplied
			: await askChoices(supplied, ask, console.log, (config) => {
					resolveProjectTeam(factoryRoot(), root, config);
				});
		const { input, plan } = planSetup(root, choices, expectedMode);
		console.log(`\n${renderPlan(plan)}`);
		showMerging({ config: choices, projectRoot: root });
		if (plan.conflicts.length) {
			process.exitCode = 2;
			return;
		}
		const answer = await ask(
			"\nType yes to write these files to the project: ",
		);
		if (answer.trim().toLowerCase() === "yes") apply(input, plan.digest);
		else {
			console.log("\nNothing was written.");
			process.exitCode = 3;
		}
	} finally {
		close();
	}
}

const settingsUsage = settingNames
	.map((name) => `[--${name} <value>]`)
	.join(" ");

const commands: Record<
	string,
	{ usage: string; run: (args: string[]) => void | Promise<void> }
> = {
	guide: {
		usage: "guide [project]",
		run: async (args) => {
			const { positionals } = parseArgs({ args, allowPositionals: true });
			if (!process.stdin.isTTY || !process.stdout.isTTY)
				throw Error(
					"The guide talks with a person, so it needs a terminal. For scripts, use setup, provision, doctor and uninstall",
				);
			// Only here, so that the jobs on GitHub Actions never load its library.
			const { createTerminal } = await import("./guide/screen.js");
			try {
				await guide({
					terminal: createTerminal(),
					machine,
					factory: { root: factoryRoot(), revision: factoryRevision() },
					project: positionals[0],
				});
			} catch (error) {
				if (error instanceof Stopped)
					console.log(`\n${error.message || "Stopped."}`);
				else {
					console.error(
						`\n${error instanceof Error ? error.message : String(error)}`,
					);
				}
				console.log(
					"What we finished stays. Start the guide again to go on from there.",
				);
				process.exitCode = error instanceof Stopped ? 130 : 1;
			}
		},
	},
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
				authorization: config.authorization,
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
		usage: `plan [project] [--config <file>] [--mode <mode>] [--json] ${settingsUsage}`,
		run: (args) => {
			const { values, positionals } = parseArgs({
				args,
				allowPositionals: true,
				options: { ...planOptions, json: flag },
			});
			const root = positionals[0] ?? process.cwd();
			const config = chosen(root, values);
			const { plan } = planSetup(root, config, values.mode);
			if (values.json)
				print({
					...plan,
					merging: previewMerging({ config, projectRoot: root }),
				});
			else {
				console.log(renderPlan(plan));
				showMerging({ config, projectRoot: root });
			}
			if (plan.conflicts.length) process.exitCode = 2;
		},
	},
	setup: {
		usage: `setup [project] [--interactive | --approve <digest>] [--config <file>] [--mode <mode>] ${settingsUsage}`,
		run: async (args) => {
			const { values, positionals } = parseArgs({
				args,
				allowPositionals: true,
				allowNegative: true,
				options: { ...planOptions, approve: text, interactive: flag },
			});
			if (values.interactive && values.approve !== undefined)
				throw Error("Use either --interactive or --approve, not both");
			const root = positionals[0] ?? process.cwd();
			if (existsSync(join(root, manifestPath)))
				await findMove(thisVersion(), root);
			const supplied = chosen(root, values);
			const interactive =
				values.interactive ??
				(process.stdin.isTTY === true && values.approve === undefined);
			if (interactive) await setupWithPerson(root, supplied, values.mode);
			else {
				const { input, plan } = planSetup(root, supplied, values.mode);
				console.log(renderPlan(plan));
				showMerging({ config: supplied, projectRoot: root });
				if (plan.conflicts.length) process.exitCode = 2;
				else if (values.approve === undefined) {
					console.log(
						`\nNothing was written. To apply this plan, run setup again with the same choices and --approve ${plan.digest}`,
					);
					process.exitCode = 3;
				} else apply(input, values.approve);
			}
		},
	},
	upgrade: {
		usage: "upgrade [project] [--interactive | --approve <digest>] [--json]",
		run: async (args) => {
			const { values, positionals } = parseArgs({
				args,
				allowPositionals: true,
				allowNegative: true,
				options: { approve: text, interactive: flag, json: flag },
			});
			const { approve, interactive, json } = values;
			if ([interactive, approve !== undefined, json].filter(Boolean).length > 1)
				throw Error("Use only one of --interactive, --approve and --json");
			const input = await upgradeInput(
				resolve(positionals[0] ?? process.cwd()),
			);
			if (json) {
				const { installation: _, ...plan } = await planUpgrade(input);
				print(plan);
				if (plan.conflicts.length) process.exitCode = 2;
				return;
			}
			await upgrade(input, {
				isInteractive: interactive ?? process.stdin.isTTY === true,
				...(approve !== undefined && { approval: approve }),
			});
		},
	},
	provision: {
		usage:
			"provision [project] --repository <owner/name> [--approve <digest>] [--json]",
		run: async (args) => {
			const { values, positionals } = parseArgs({
				args,
				allowPositionals: true,
				options: { repository: text, approve: text, json: flag },
			});
			const root = positionals[0] ?? process.cwd();
			const config = loadProjectConfig(join(root, configPath));
			const { repository, approve } = values;
			if (repository === undefined)
				throw Error("Name the repository with --repository <owner/name>");
			const token = process.env.GITHUB_TOKEN;
			if (!token)
				throw Error(
					"Set GITHUB_TOKEN to a token of yours that can administer the repository",
				);
			const client = createClient({
				transport: fetchTransport,
				repository,
				token: new Secret(token),
			});
			const { plan, refused } =
				approve === undefined
					? {
							plan: planProvisioning(config, await readResources(client)),
							refused: [],
						}
					: await provision({ client, config, approval: approve });
			const merging = coversMerging(config)
				? previewMerging({
						config,
						projectRoot: root,
						current: await readResources(client),
					})
				: undefined;
			if (values.json) print({ ...plan, refused, merging });
			else {
				console.log(renderProvisioning(plan));
				if (merging) console.log(`\n${renderMerging(merging)}`);
				for (const { kind, name, reason } of refused)
					console.log(`GitHub refused ${kind} ${name}: ${reason}`);
			}
			if (refused.length) process.exitCode = 1;
			else if (approve === undefined && changesOf(plan).length) {
				if (!values.json)
					console.log(
						`\nNothing was changed. To apply this plan, run provision again with --approve ${plan.digest}`,
					);
				process.exitCode = 3;
			}
		},
	},
	simulate: {
		usage:
			"simulate <ticket.json> [project] [--assessment <file>] [--scenario <file>] [--live --authorize <ticket>]",
		run: async (args) => {
			const { values, positionals } = parseArgs({
				args,
				allowPositionals: true,
				options: {
					assessment: text,
					scenario: text,
					live: flag,
					authorize: text,
				},
			});
			const [ticketPath, root = process.cwd()] = positionals;
			if (ticketPath === undefined) throw Error("Name a ticket file");
			if (values.live && values.assessment !== undefined)
				throw Error("Use either --live or --assessment, not both");
			if (values.authorize !== undefined && !values.live)
				throw Error("--authorize only applies to --live");
			const ticket = readJson(ticketPath);
			const config = loadProjectConfig(join(root, configPath));
			const merging = previewMerging({ config, projectRoot: root });
			const report = await simulate({
				config,
				mergesItself: merging?.isAllowed ?? false,
				team: resolveProjectTeam(factoryRoot(), root, config),
				checks: discoverRepository(root).testCommands.map((t) => t.command),
				ticket,
				...(values.scenario !== undefined && {
					scenario: readJson(values.scenario),
				}),
				...(values.assessment !== undefined && {
					assessment: {
						kind: "supplied",
						value: readJson(values.assessment),
					},
				}),
				...(values.live && {
					assessment: {
						kind: "live",
						authorization: { ticket: Number(values.authorize) },
						assess: () => {
							throw Error("This version has no provider for live assessments");
						},
					},
				}),
			});
			print({ ...report, merging });
		},
	},
	uninstall: {
		usage: "uninstall [project] [--approve <digest>]",
		run: (args) => {
			const { values, positionals } = parseArgs({
				args,
				allowPositionals: true,
				options: { approve: text },
			});
			const root = positionals[0] ?? process.cwd();
			const plan = planRemoval(factoryRoot(), root);
			console.log(renderRemoval(plan));
			if (values.approve === undefined) {
				console.log(
					`\nNothing was removed. To go ahead, run uninstall again with --approve ${plan.digest}`,
				);
				process.exitCode = 3;
				return;
			}
			removeInstallation(factoryRoot(), root, values.approve);
			console.log(`\nRemoved the factory from ${root}`);
		},
	},
	doctor: {
		usage: "doctor [project] [--json]",
		run: (args) => {
			const { values, positionals } = parseArgs({
				args,
				allowPositionals: true,
				options: { json: flag },
			});
			const results = diagnose({
				factoryRoot: factoryRoot(),
				factoryRevision: factoryRevision(),
				projectRoot: positionals[0] ?? process.cwd(),
			});
			if (values.json) print(results);
			else
				for (const { status, check, detail } of results)
					console.log(`${status.padEnd(9)}${check}: ${detail}`);
			if (results.some((result) => result.status === "failed"))
				process.exitCode = 1;
		},
	},
	"verify-runtime": {
		usage:
			"verify-runtime [project] --revision <commit> --entry-point <version>",
		run: (args) => {
			const { values, positionals } = parseArgs({
				args,
				allowPositionals: true,
				options: { revision: text, "entry-point": text },
			});
			const problems = verifyRuntime({
				factoryRoot: factoryRoot(),
				projectRoot: positionals[0] ?? process.cwd(),
				revision: values.revision ?? "",
				entryPoint: Number(values["entry-point"]),
			});
			if (!problems.length) return console.log("This runtime fits the project");
			for (const problem of problems) console.error(printable(problem));
			process.exitCode = 1;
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
