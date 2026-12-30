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
import { parseProjectConfig } from "../../config/src/index.js";
import { applyInstallation, planInstallation, verifyRuntime } from "./index.js";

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
	expect(verify().join("\n")).toContain("grants GitHub permissions");
	rmSync(join(projectRoot, workflow));
	expect(verify().join("\n")).toContain("is missing");
});
