import { rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
	everything,
	files,
	GuideWorld,
	workflow,
} from "../../../../tests/support/guide-world.js";

// Each walk runs Git many times, which takes longer on a busy machine.
vi.setConfig({ testTimeout: 60_000 });

let world: GuideWorld;
beforeEach(() => {
	world = new GuideWorld();
	world.addApp(11, "engineering");
	world.addApp(22, "review");
});
afterEach(() => world.remove());

it("removes the factory after the rule is off, and says what stays", async () => {
	await world.walk(...everything);
	const [ruleset] = world.github.rulesets;
	if (!ruleset) throw Error("No rule");
	ruleset.enforcement = "active";
	const { ending, text } = await world.walk(
		[/number/, "2"],
		[/open it in your browser/, ""],
		[
			/look again/,
			() => {
				expect(world.published).toContain(workflow);
				ruleset.enforcement = "disabled";
				return "";
			},
		],
		files,
	);
	expect(ending).toBe("finished");
	expect(text).toContain("Save changes");
	expect(text).toContain("factory-trusted and factory-agents");
	expect(world.published).toEqual([".github/workflows/ci.yml", "package.json"]);
	expect(world.git("status", "--porcelain")).toBe("");
	expect(world.github.environments.size).toBe(2);
});

it("finishes a removal whose commit failed", async () => {
	await world.walk(...everything);
	world.refuseCommits(true);
	const first = await world.walk([/number/, "2"], files, [/look again/, ""]);
	expect(first.ending).toBe("stopped");
	expect(world.has(workflow)).toBe(false);
	world.refuseCommits(false);
	const { ending, text } = await world.walk([/commit the removal/, "yes"]);
	expect(ending).toBe("finished");
	expect(text).toContain("You were taking the factory out");
	expect(world.published).not.toContain(workflow);
});

it("ends a removal through a pull request with what stays on GitHub", async () => {
	await world.walk(...everything);
	world.protectMain();
	const first = await world.walk(
		[/number/, "2"],
		files,
		[/number/, "2"],
		[/open it in your browser/, ""],
	);
	expect(first.ending).toBe("stopped");
	world.squash(world.git("branch", "--show-current"));
	const { ending, text } = await world.walk();
	expect(ending).toBe("finished");
	expect(text).toContain("The factory is out of your project");
	expect(text).toContain("factory-trusted and factory-agents");
	expect(text).not.toContain("Step 1 of 7");
});

it("does not call the factory gone while its workflow is there", async () => {
	await world.walk(...everything);
	world.write(workflow, `${world.read(workflow)}  extra:\n    steps: []\n`);
	const { text } = await world.walk([/number/, "2"], files);
	expect(text).toContain("Your latest change to it goes into the commit too");
	expect(text).toContain("is still on main");
	expect(text).not.toContain("starts no more work");
});

it("does not take a lost record for a removal", async () => {
	await world.walk(...everything);
	world.git("rm", "-q", "--cached", ".factory/installation.json");
	world.git("reset", "-q");
	rmSync(join(world.project, ".factory/installation.json"));
	const { ending, text } = await world.walk();
	expect(ending).toBe("stopped");
	expect(text).toContain("git checkout HEAD -- .factory/installation.json");
	expect(world.published).toContain(".factory/installation.json");
});
