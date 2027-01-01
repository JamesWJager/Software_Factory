import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import {
	loadProjectConfig,
	parseProjectConfig,
} from "../../config/src/index.js";
import { applyInstallation, planInstallation, verifyRuntime } from "./index.js";
import { recordOf } from "./manifest.js";

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0))
		rmSync(root, { recursive: true, force: true });
});
const revision = "a".repeat(40);
const workflow = ".github/workflows/software-factory.yml";
function installed() {
	const projectRoot = mkdtempSync(join(tmpdir(), "factory-runtime-"));
	roots.push(projectRoot);
	const input = {
		factoryRoot: process.cwd(),
		factoryRevision: revision,
		projectRoot,
		choices: parseProjectConfig("{}"),
	};
	applyInstallation(input, planInstallation(input).digest);
	const edit = (path: string, change: (text: string) => string) => {
		const file = join(projectRoot, path);
		writeFileSync(file, change(readFileSync(file, "utf8")));
	};
	const verify = (over = {}) =>
		verifyRuntime({
			factoryRoot: process.cwd(),
			projectRoot,
			revision,
			entryPoint: 1,
			node: "24.1.0",
			...over,
		});
	return { projectRoot, edit, verify };
}

it("accepts a project that was set up with this revision", () => {
	expect(installed().verify()).toEqual([]);
});

it.each([
	["another entry point", { entryPoint: 2 }, "entry point 2"],
	["an older Node", { node: "22.9.0" }, "Node 24"],
	["another revision", { revision: "b".repeat(40) }, "factory.lock"],
	["no real revision", { revision: "main" }, "full commit"],
])("refuses %s", (_case, over, problem) => {
	expect(installed().verify(over).join("\n")).toContain(problem);
});

it("refuses an edited lockfile", () => {
	const { edit, verify } = installed();
	edit(".factory/factory.lock", (text) =>
		text.replace(/"digest": "[a-f0-9]{8}/, '"digest": "00000000'),
	);
	expect(verify().join("\n")).toContain("factory.lock");
});

it("refuses instructions of the project that setup has not seen", () => {
	const { projectRoot, verify } = installed();
	const folder = join(projectRoot, ".factory/skills/deploying");
	mkdirSync(folder, { recursive: true });
	writeFileSync(
		join(folder, "SKILL.md"),
		"---\nname: deploying\ndescription: How we deploy\n---\nPush to main.",
	);
	expect(verify().join("\n")).toContain("factory.lock");
});

it("refuses an invalid configuration", () => {
	const { edit, verify } = installed();
	edit(".factory/config.yml", () => "autonomyLevel: 9");
	expect(verify().join("\n")).toContain("Invalid project configuration");
});

it("accepts an edited workflow only while it keeps the boundaries", () => {
	const { projectRoot, edit, verify } = installed();
	edit(workflow, (text) => `# ours\n${text.replace(": 10", ": 20")}`);
	expect(verify()).toEqual([]);
	edit(workflow, (text) =>
		text.replace("permissions: {}", "permissions: write-all"),
	);
	expect(verify().join("\n")).toContain("permissions is not what setup writes");
	rmSync(join(projectRoot, workflow));
	expect(verify().join("\n")).toContain("is missing");
});

it("gives the workflow its jobs once the project named its credentials", () => {
	const { projectRoot, edit, verify } = installed();
	const input = () => ({
		factoryRoot: process.cwd(),
		factoryRevision: revision,
		projectRoot,
		choices: loadProjectConfig(join(projectRoot, ".factory/config.yml")),
	});
	const update = () => {
		const plan = planInstallation(input());
		expect(plan.conflicts).toEqual([]);
		applyInstallation(input(), plan.digest);
		expect(verify()).toEqual([]);
		return readFileSync(join(projectRoot, workflow), "utf8");
	};
	const credentials = (key: string) => () =>
		`autonomyLevel: 2\nidentities: { engineering: { appId: 1 } }\ncredentials: { providerSecret: ${key} }\n`;
	edit(".factory/config.yml", credentials("OLD_KEY"));
	expect(verify().join("\n")).toContain("not what setup writes");
	expect(update()).toContain("secrets.OLD_KEY");
	// Another name for a secret is a change of the project's, not a conflict.
	edit(workflow, (text) => text.replace(": 90", ": 120"));
	edit(".factory/config.yml", credentials("NEW_KEY"));
	const text = update();
	expect(text).toContain("secrets.NEW_KEY");
	expect(text).not.toContain("OLD_KEY");
	expect(text).toContain("timeout-minutes: 120");
});

it("needs an App of its own for reviews", () => {
	const { edit, verify } = installed();
	edit(
		".factory/config.yml",
		() => "autonomyLevel: 3\nidentities: { engineering: { appId: 1 } }\n",
	);
	expect(verify().join("\n")).toContain("needs identities.review");
});

it("updates a workflow the project adjusted and keeps its time limits", () => {
	const { projectRoot, edit } = installed();
	edit(workflow, (text) => `# ours\n${text.replace(": 10", ": 20")}`);
	const input = (factoryRevision: string) => ({
		factoryRoot: process.cwd(),
		factoryRevision,
		projectRoot,
		choices: parseProjectConfig("{}"),
	});
	const same = planInstallation(input(revision));
	expect(same.files.map((file) => file.action)).toContain("unchanged");
	expect(same.conflicts).toEqual([]);
	const next = "b".repeat(40);
	const plan = planInstallation(input(next));
	expect(plan.files.find((file) => file.path === workflow)?.action).toBe(
		"update",
	);
	applyInstallation(input(next), plan.digest);
	const text = readFileSync(join(projectRoot, workflow), "utf8");
	expect(text).toContain(`runtime@${next}`);
	expect(text).toContain("timeout-minutes: 20");
	expect(planInstallation(input(next)).conflicts).toEqual([]);
	edit(workflow, (content) => content.replace("ubuntu-24.04", "self-hosted"));
	expect(planInstallation(input(next)).conflicts).toEqual([workflow]);
});

it("updates an adjusted workflow that an earlier factory wrote another way", () => {
	const { projectRoot, edit } = installed();
	edit(
		".factory/config.yml",
		() =>
			"autonomyLevel: 3\nidentities: { engineering: { appId: 1 }, review: { appId: 2 } }\ncredentials: { providerSecret: CLAUDE_KEY }\n",
	);
	const input = () => ({
		factoryRoot: process.cwd(),
		factoryRevision: revision,
		projectRoot,
		choices: loadProjectConfig(join(projectRoot, ".factory/config.yml")),
	});
	applyInstallation(input(), planInstallation(input()).digest);
	// Before clearances, no label on a pull request started the factory.
	let earlier = "";
	edit(workflow, (text) => {
		earlier = text.replace(/\n +- labeled\n +- unlabeled/, "");
		expect(earlier).not.toBe(text);
		return earlier.replace(": 90", ": 120");
	});
	const planned = () =>
		planInstallation(input()).files.find(({ path }) => path === workflow);
	// Whatever else differs could have been changed here.
	expect(planned()?.action).toBe("conflict");
	const { unadjusted } = recordOf(workflow, earlier);
	edit(".factory/installation.json", (text) => {
		const manifest = JSON.parse(text);
		Object.assign(manifest.files[workflow], { unadjusted });
		return JSON.stringify(manifest);
	});
	expect(planned()).toMatchObject({
		action: "update",
		content: expect.stringMatching(/- unlabeled[\s\S]*timeout-minutes: 120/),
	});
});
