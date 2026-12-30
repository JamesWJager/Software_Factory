import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { parse } from "yaml";
import { ticketDocumentSchema } from "../../claims/src/documents.js";
import { projectConfigSchema } from "../../config/src/index.js";
import { projectLockSchema } from "../../installation/src/index.js";
import { manifestSchema } from "../../installation/src/manifest.js";
import { registry } from "../../registry/src/index.js";
import { readCompatibility } from "./index.js";

it("declares the versions the parts of this compatibility really have", () => {
	const compatibility = readCompatibility(".");
	expect(compatibility.formats).toEqual({
		config: projectConfigSchema.parse({}).version,
		lock: projectLockSchema.shape.version.value,
		installation: manifestSchema.shape.version.value,
		state: ticketDocumentSchema.shape.version.value,
	});
	expect(compatibility.skills).toBe(registry(".").revision);
	const { engines } = JSON.parse(readFileSync("package.json", "utf8"));
	expect(engines.node).toBe(`>=${compatibility.node}`);
});

it("ships an action that builds and runs only its own files", () => {
	const action = parse(
		readFileSync(".github/actions/runtime/action.yml", "utf8"),
	);
	const { packageManager } = JSON.parse(readFileSync("package.json", "utf8"));
	const text = JSON.stringify(action);
	expect(text).toContain(packageManager);
	expect(action.runs.using).toBe("composite");
	for (const step of action.runs.steps) {
		if (step.uses) expect(step.uses).toMatch(/@[a-f0-9]{40}$/);
		// Values reach commands as variables, so none of them becomes a command.
		if (step.run) expect(step.run).not.toContain("${{");
	}
	expect(text).toContain("--ignore-scripts");
});
