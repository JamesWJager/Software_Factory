import { rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
	everything,
	files,
	GuideWorld,
	openPage,
	pick,
	rule,
	workflow,
} from "../../../../tests/support/guide-world.js";

// Each walk runs Git many times, which takes longer on a busy machine.
vi.setConfig({ testTimeout: 60_000 });

const remove = pick("Remove the factory");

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
		remove,
		openPage,
		[
			/come back here/,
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
	const first = await world.walk(remove, files, [
		/Fix that in your project/,
		"",
	]);
	expect(first.ending).toBe("stopped");
	expect(world.has(workflow)).toBe(false);
	world.refuseCommits(false);
	const { ending, text } = await world.walk([/together with what I do/, "yes"]);
	expect(ending).toBe("finished");
	expect(text).toContain("You were taking the factory out");
	expect(world.published).not.toContain(workflow);
});

it("ends a removal through a pull request with what stays on GitHub", async () => {
	await world.walk(...everything);
	world.protectMain();
	const first = await world.walk(
		remove,
		files,
		[/What should I do/, "Use a pull request"],
		openPage,
	);
	expect(first.ending).toBe("stopped");
	world.squash(world.git("branch", "--show-current"));
	const { ending, text } = await world.walk();
	expect(ending).toBe("finished");
	expect(text).toContain("starts no more work");
	expect(text).toContain("factory-trusted and factory-agents");
	expect(text).not.toMatch(/Step 1 of \d: Choose/);
});

/** The person changed the workflow, so the removal leaves it there. */
async function setUpWithOwnWorkflow() {
	await world.walk(...everything);
	world.write(workflow, `${world.read(workflow)}  extra:\n    steps: []\n`);
}

it("does not call the factory gone while its workflow is there", async () => {
	await setUpWithOwnWorkflow();
	const { ending, text } = await world.walk(
		remove,
		[/together with what I do/, "yes"],
		files,
	);
	expect(ending).toBe("finished");
	expect(text).toContain("is still on main");
	expect(text).not.toContain("starts no more work");
});

it("finishes that removal too when it was interrupted", async () => {
	await setUpWithOwnWorkflow();
	world.protectMain();
	const first = await world.walk(
		remove,
		[/together with what I do/, "yes"],
		files,
	);
	expect(first.ending).toBe("stopped");
	const second = await world.walk(
		[/together with what I do/, "yes"],
		[/What should I do/, "Use a pull request"],
		openPage,
	);
	expect(second.text).toContain("You were taking the factory out");
	world.squash(world.git("branch", "--show-current"));
	const third = await world.walk();
	expect(third.ending).toBe("finished");
	expect(third.text).toContain("is still on main");
	expect(third.text).not.toContain("starts no more work");
});

it("removes files that never got into a commit", async () => {
	world.refuseCommits(true);
	await world.walk(...everything.slice(0, everything.indexOf(rule)), [
		/Fix that in your project/,
		"",
	]);
	expect(world.has(workflow)).toBe(true);
	const { text } = await world.walk(
		remove,
		[/together with what I do/, "yes"],
		files,
	);
	expect(text).toContain("starts no more work");
	expect(world.git("status", "--porcelain")).toBe("");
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
