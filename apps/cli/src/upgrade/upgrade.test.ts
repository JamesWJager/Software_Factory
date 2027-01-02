import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { parse } from "yaml";
import { appPermissions } from "../../../../adapters/github/src/auth.js";
import { parseProjectConfig } from "../../../../packages/config/src/index.js";
import {
	applyInstallation,
	digest,
	planInstallation,
} from "../../../../packages/installation/src/index.js";
import { switches } from "../../../../packages/switches/src/index.js";
import {
	earlierProject,
	read,
	twoVersions,
	workflowPath,
	write,
} from "../../../../tests/support/upgrade-world.js";
import { machine } from "../guide/machine.js";
import { gitIn } from "../guide/project.js";
import { permissionsIn, switchesIn } from "./needs.js";
import { applyUpgrade, planUpgrade } from "./plan.js";
import { renderLines, renderUpgrade } from "./render.js";

// Git and the registry take longer on a busy machine.
vi.setConfig({ testTimeout: 20_000, hookTimeout: 20_000 });

const configPath = ".factory/config.yml";
const lockPath = ".factory/factory.lock";
const manifestPath = ".factory/installation.json";
const mine = [configPath, lockPath, manifestPath, workflowPath];

const folder = mkdtempSync(join(tmpdir(), "factory-upgrade-"));
afterAll(() => rmSync(folder, { recursive: true, force: true }));
let factory: ReturnType<typeof twoVersions>;
beforeAll(() => {
	factory = twoVersions(join(folder, "factory"));
});
let count = 0;
let project: string;
beforeEach(() => {
	project = earlierProject(join(folder, `project-${++count}`), factory.earlier);
});

const input = (revision = factory.latest) => ({
	factory: {
		root: factory.root,
		revision,
		git: gitIn(machine, factory.root),
	},
	projectRoot: project,
	repository: "acme/shop",
});
const preview = async () => renderUpgrade(await planUpgrade(input()));
const contents = () => mine.map((path) => read(project, path));
/** Changes a file the way its owner would. */
const edit = (path: string, from: string | RegExp, to: string) => {
	const text = read(project, path);
	expect(text).toMatch(from);
	write(project, path, text.replace(from, to));
};
/** Changes a file the way the factory would, so that it is no edit. */
function rewrite(path: string, change: (text: string) => string) {
	write(project, path, change(read(project, path)));
}
const titles = (text: string) =>
	[...text.matchAll(/^Step \d of \d: (.*)$/gm)].map(([, title]) => title);

it("shows both versions, the files, the pins and the new settings, and writes nothing", async () => {
	const before = contents();
	const text = await preview();
	expect(text).toContain(
		`Your project uses  0.1.0, ${factory.earlier.slice(0, 7)}`,
	);
	expect(text).toContain(
		`This copy has      0.1.0, ${factory.latest.slice(0, 7)}`,
	);
	expect(text).toContain(`stays    ${configPath}`);
	expect(text).toContain(`changed  ${lockPath}`);
	expect(text).toContain(`changed  ${workflowPath}`);
	expect(text).toContain(
		`Factory: ${factory.earlier.slice(0, 7)} to ${factory.latest.slice(0, 7)}`,
	);
	expect(text).toContain("budgets.maxWeeklyAiCost: not set");
	expect(text).toContain('budgets.weekStartsOn: "monday"');
	expect(text).toContain("showCosts: true");
	// It had this one already.
	expect(text).not.toContain("maxCostPerTicket");
	expect(contents()).toEqual(before);
});

it("names an agent whose pinned version changes", async () => {
	rewrite(lockPath, (text) => {
		const lock = JSON.parse(text);
		lock.agents.reviewer.version = "0.0.9";
		lock.agents.security.digest = "a".repeat(64);
		lock.agents.retired = lock.agents.security;
		const { qa: _, ...agents } = lock.agents;
		return JSON.stringify({ ...lock, agents });
	});
	const record = JSON.parse(read(project, manifestPath));
	record.files[lockPath] = { digest: null, previous: null };
	record.files[lockPath].digest = digest(read(project, lockPath));
	write(project, manifestPath, JSON.stringify(record));
	const { pins } = await planUpgrade(input());
	expect(pins).toEqual([
		{ name: "Agent security", change: "changed" },
		{ name: "Agent reviewer", change: "0.0.9 to 0.1.0" },
		{ name: "Agent retired", change: "no longer used" },
		{ name: "Agent qa", change: "new" },
	]);
});

it("keeps what the owner chose, wrote and adjusted, and has nothing left to do afterwards", async () => {
	edit(configPath, "maxAttempts: 3", "maxAttempts: 2 # Two are enough");
	edit(workflowPath, /timeout-minutes: 90/, "timeout-minutes: 45 # Slow tests");
	edit(workflowPath, "  schedule:", "  # At night too.\n  schedule:");
	edit(workflowPath, /^name:/m, "# Ask Kim about this file.\nname:");
	const config = read(project, configPath);
	const { digest: approval } = await planUpgrade(input());
	await applyUpgrade(input(), approval);
	expect(read(project, configPath)).toBe(config);
	const workflow = parse(read(project, workflowPath));
	expect(workflow.jobs.agent["timeout-minutes"]).toBe(45);
	const text = read(project, workflowPath);
	expect(text).toContain(`runtime@${factory.latest}`);
	expect(text).toMatch(/^# Written by .*\n# Ask Kim about this file\.\nname:/);
	expect(text).toContain("  # At night too.\n  schedule:");
	expect(text).toContain("timeout-minutes: 45 # Slow tests\n");
	expect(JSON.parse(read(project, lockPath)).factory).toBe(factory.latest);

	const after = contents();
	const again = await planUpgrade(input());
	expect(new Set(again.files.map(({ action }) => action))).toEqual(
		new Set(["unchanged"]),
	);
	expect(renderUpgrade(again)).toContain("there is nothing to change");
	await applyUpgrade(input(), again.digest);
	expect(contents()).toEqual(after);
});

it("leaves the merge to people where they merge", async () => {
	const config = parse(read(project, configPath));
	expect(config.autonomyLevel).toBe(3);
	expect(await preview()).toContain("so does who may merge");
	await applyUpgrade(input(), (await planUpgrade(input())).digest);
	expect(parse(read(project, configPath))).toEqual(config);
});

it("says that an upgrade starts no automatic merges where level 4 could not merge before", async () => {
	expect(await preview()).not.toContain("Automatic merges");
	edit(configPath, "autonomyLevel: 3", "autonomyLevel: 4");
	const config = read(project, configPath);
	const text = await preview();
	expect(text).toMatch(
		/Automatic merges: this upgrade does not turn them on[\s\S]*can merge its own pull requests by itself[\s\S]*People go on merging until you allow it[\s\S]*mergeInto: main/,
	);
	await applyUpgrade(input(), (await planUpgrade(input())).digest);
	expect(read(project, configPath)).toBe(config);
	// The next upgrade comes from a version that could merge already.
	const next = await planUpgrade(await useRecentVersion());
	expect(renderUpgrade(next)).not.toContain("Automatic merges");
});

it.each([
	[
		"the configuration",
		() => edit(configPath, "maxAttempts: 3", "maxAttempts: 4"),
	],
	["the time limits", () => edit(workflowPath, "minutes: 90", "minutes: 80")],
	[
		"the skills of the project",
		() =>
			write(
				project,
				".factory/skills/mine/SKILL.md",
				"---\nname: mine\ndescription: Local guidance\n---\n\nFollow it.\n",
			),
	],
])("does not accept an approval from before a change to %s", async (_, change) => {
	const { digest: approval } = await planUpgrade(input());
	change();
	const before = contents();
	await expect(applyUpgrade(input(), approval)).rejects.toThrow(
		"Approval does not match",
	);
	expect(contents()).toEqual(before);
});

it("stops at a file that somebody edited, before it writes any", async () => {
	edit(workflowPath, "ubuntu-24.04", "self-hosted");
	const before = contents();
	const upgrade = await planUpgrade(input());
	expect(upgrade.conflicts).toEqual([workflowPath]);
	const text = renderUpgrade(upgrade);
	expect(text).toContain(`conflict ${workflowPath} (Edited since`);
	expect(text).toContain("writes nothing");
	expect(titles(text)).toEqual([]);
	await expect(applyUpgrade(input(), upgrade.digest)).rejects.toThrow(
		"Resolve conflicts first",
	);
	expect(contents()).toEqual(before);
});

it("does not take a project back to an older version", async () => {
	await applyUpgrade(input(), (await planUpgrade(input())).digest);
	// A newer version may have settings that this one does not know.
	rewrite(configPath, (text) => `${text}later: true\n`);
	await expect(planUpgrade(input(factory.earlier))).rejects.toThrow(
		/already uses a newer version.*Going back is not supported/,
	);
});

it("does not guess about a version that is not in its history", async () => {
	for (const path of [lockPath, workflowPath])
		rewrite(path, (text) => text.replaceAll(factory.earlier, "c".repeat(40)));
	await expect(planUpgrade(input())).rejects.toThrow(
		/uses version ccccccc .*does not know.*git pull/,
	);
	const aside = factory.git(
		...["commit-tree", `${factory.earlier}^{tree}`, "-m", "Aside"],
	);
	for (const path of [lockPath, workflowPath])
		rewrite(path, (text) => text.replaceAll("c".repeat(40), aside));
	await expect(planUpgrade(input())).rejects.toThrow(
		"can't tell whether its version",
	);
});

it.each([
	[configPath, (text: string) => text.replace("version: 1", "version: 2"), 1],
	[lockPath, (text: string) => text.replace('"version": 1', '"version": 9'), 1],
	[
		manifestPath,
		(text: string) => text.replace('"version":2', '"version":3'),
		2,
	],
])("refuses an unknown format of %s", async (path, change, known) => {
	rewrite(path, change);
	const before = contents();
	await expect(planUpgrade(input())).rejects.toThrow(
		new RegExp(`${path} has format \\d, .* reads only format ${known}`),
	);
	expect(contents()).toEqual(before);
});

it("refuses a version whose records it cannot read", async () => {
	const manifest = JSON.parse(read(factory.root, "compatibility.json"));
	manifest.formats.state = 7;
	write(factory.root, "compatibility.json", JSON.stringify(manifest));
	try {
		await expect(planUpgrade(input())).rejects.toThrow(
			"writes its state in format 1, and this version reads only format 7",
		);
	} finally {
		factory.git("checkout", "--", "compatibility.json");
	}
});

it("says so where there is nothing to upgrade, or not enough to go by", async () => {
	rmSync(join(project, configPath));
	await expect(planUpgrade(input())).rejects.toThrow("are not complete");
	rmSync(join(project, ".factory"), { recursive: true });
	await expect(planUpgrade(input())).rejects.toThrow("There is no factory in");
});

it("goes on after an upgrade that was interrupted between two files", async () => {
	const old = read(project, workflowPath);
	const { digest: approval } = await planUpgrade(input());
	await applyUpgrade(input(), approval);
	const record = JSON.parse(read(project, manifestPath));
	const { digest: pending, ...rest } = record.files[workflowPath];
	record.files[workflowPath] = { ...rest, digest: null, pending };
	record.files[workflowPath].digest = digest(old);
	write(project, manifestPath, JSON.stringify(record));
	write(project, workflowPath, old);

	const resumed = await planUpgrade(input());
	expect(resumed.from.revision).toBe(factory.earlier);
	expect(resumed.steps).toHaveLength(6);
	const text = renderUpgrade(resumed);
	// The lockfile is written already, but no commit has it yet.
	expect(text).toContain(`git add ${lockPath} ${workflowPath} ${manifestPath}`);
	expect(text).toContain("an interrupted run already wrote the new ones");
	await applyUpgrade(input(), resumed.digest);
	expect(read(project, workflowPath)).toContain(factory.latest);
});

it("finishes the record of an upgrade that was interrupted at its end", async () => {
	await applyUpgrade(input(), (await planUpgrade(input())).digest);
	const complete = read(project, manifestPath);
	const record = JSON.parse(complete);
	const file = record.files[workflowPath];
	record.files[workflowPath] = { ...file, digest: null, pending: file.digest };
	write(project, manifestPath, JSON.stringify(record));
	const upgrade = await planUpgrade(input());
	expect(upgrade.isNeeded).toBe(true);
	expect(renderUpgrade(upgrade)).toContain("an earlier run was interrupted");
	await applyUpgrade(input(), upgrade.digest);
	expect(JSON.parse(read(project, manifestPath))).toEqual(JSON.parse(complete));
	expect((await planUpgrade(input())).isNeeded).toBe(false);
});

it("shows the steps again until GitHub has the new version", async () => {
	const published = read(project, workflowPath);
	const { steps } = await planUpgrade(input());
	await applyUpgrade(input(), (await planUpgrade(input())).digest);
	const waiting = await planUpgrade({ ...input(), published });
	expect(waiting.isNeeded).toBe(false);
	expect(waiting.steps).toEqual(steps);
	expect(renderUpgrade(waiting)).toContain("Go on where you stopped");
	const merged = { ...input(), published: read(project, workflowPath) };
	expect((await planUpgrade(merged)).steps).toEqual([]);
});

it("shows what the project's files hold as text, never as signs to the terminal", async () => {
	edit(workflowPath, "  schedule:", "  # \u001b[2K\u202eodd\n  schedule:");
	const upgrade = await planUpgrade(input());
	const text = renderLines(upgrade);
	expect(text).toContain("\\u001b[2K\\u202eodd");
	for (const sign of ["\u001b", "\u202e"]) expect(text).not.toContain(sign);
	// Programs could disagree on what such a comment ends, so it goes.
	await applyUpgrade(input(), upgrade.digest);
	expect(read(project, workflowPath)).not.toContain("odd");
});

it("does not take a comment for something that the version can do", async () => {
	edit(workflowPath, /^name:/m, "# No skip-factory-review here yet.\nname:");
	const [propose] = (await planUpgrade(input())).steps;
	expect(propose?.todo).toEqual(["Open the pull request on GitHub."]);
});

it("lists what the owner does on GitHub in an order that leaves nothing half upgraded", async () => {
	const text = await preview();
	expect(titles(text)).toEqual([
		"Put the files into a pull request, and leave it open",
		"Let the work under way end",
		"Stop the factory, so that no new work starts",
		"Give your engineering App its new permission: Variables: Read-only",
		"Merge the pull request",
		"Turn the factory on again, and see whether it starts",
	]);
	// Every file that changed, and no other.
	expect(text).toContain(
		`git add ${lockPath} ${workflowPath} ${manifestPath}\n`,
	);
	expect(text).toContain(
		`git switch -c upgrade-software-factory-${factory.latest.slice(0, 7)}\n`,
	);
	// It has no switch and no label yet.
	expect(text).toContain('choose "Disable workflow"');
	expect(text).toContain('press "Enable workflow"');
	expect(text).not.toMatch(/Set FACTORY_ENABLED/);
	expect(text).not.toContain("skip-factory-review");
	expect(text).toContain("turn it off for this one merge");
	expect(text).toContain("https://github.com/acme/shop/settings/rules");
	for (const { name } of switches) expect(text).toContain(`  ${name} stops`);
	expect(text).toContain("undoing the pull request is not always enough");
});

/** Moves the project to a version that already has what the latest one has. */
async function useRecentVersion() {
	await applyUpgrade(input(), (await planUpgrade(input())).digest);
	factory.git("commit", "-q", "--allow-empty", "-m", "Next");
	return input(factory.git("rev-parse", "HEAD"));
}

it("leaves out what an upgrade does not need, and uses the switch and the label once they are there", async () => {
	const upgrade = await planUpgrade(await useRecentVersion());
	const text = renderUpgrade(upgrade);
	expect(titles(text)).toEqual([
		"Put the files into a pull request, and leave it open",
		"Let the work under way end",
		"Stop the factory, so that no new work starts",
		"Merge the pull request",
		"Turn the factory on again, and see whether it starts",
	]);
	expect(text).toContain("Set FACTORY_ENABLED to false");
	expect(text).toContain("Set FACTORY_ENABLED to true");
	expect(text).not.toContain("able workflow");
	// A stopped factory does not answer the label, so it comes first.
	const [propose = "", ...later] = text.split(/^Step \d of \d: .*$/m).slice(1);
	expect(propose).toContain("skip-factory-review");
	expect(later.join("")).not.toContain("skip-factory-review");
	// The factory may not have answered, as in an early version or a pause.
	expect(later.join("")).toContain("still holds it back");
	for (const heading of ["New settings", "New permissions", "New switches"])
		expect(text).not.toContain(heading);
});

it("has no work to stop where the factory was never connected", async () => {
	project = join(folder, "unconnected");
	write(project, "main.go", "");
	const setup = {
		factoryRoot: factory.root,
		factoryRevision: factory.earlier,
		projectRoot: project,
		choices: parseProjectConfig("{}"),
	};
	applyInstallation(setup, planInstallation(setup).digest);
	const text = await preview();
	expect(titles(text)).toEqual([
		"Put the files into a pull request, and leave it open",
		"Merge the pull request",
	]);
	expect(text).not.toContain("rule");
});

it("finds in its own code what it compares earlier versions by", () => {
	const source = read(".", "adapters/github/src/auth.ts");
	for (const identity of ["engineering", "review"] as const)
		expect(permissionsIn(source, identity)).toEqual(appPermissions(identity));
	expect(switchesIn(read(".", "packages/switches/src/index.ts"))).toEqual(
		switches,
	);
});
