import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { parseProjectConfig } from "../../config/src/index.js";
import type { CurrentResources } from "./index.js";
import { previewMerging, renderMerging } from "./index.js";

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0))
		rmSync(root, { recursive: true, force: true });
});
function project(files: Record<string, string> = {}) {
	const root = mkdtempSync(join(tmpdir(), "factory-merging-"));
	roots.push(root);
	for (const [path, text] of Object.entries(files)) {
		mkdirSync(dirname(join(root, path)), { recursive: true });
		writeFileSync(join(root, path), text);
	}
	return root;
}
const level4 =
	"{autonomyLevel: 4, identities: {engineering: {appId: 11}, review: {appId: 22}}}";
const preview = (
	files: Record<string, string>,
	yaml = level4,
	current?: Partial<CurrentResources>,
) => {
	const found = previewMerging({
		config: parseProjectConfig(yaml),
		projectRoot: project(files),
		...(current && { current: current as CurrentResources }),
	});
	return found && renderMerging(found);
};
const cloned = {
	".git/refs/remotes/origin/HEAD": "ref: refs/remotes/origin/trunk\n",
};

it.each([1, 2, 3])("has nothing to say at level %i", (level) => {
	expect(preview(cloned, `autonomyLevel: ${level}`)).toBeUndefined();
});

it("names what automatic merging needs, and that nothing is merged yet", () => {
	const text = preview(cloned);
	expect(text).toContain("The factory merges nothing yet");
	expect(text).toContain("set pullRequests.mergeInto to trunk");
	expect(text).toMatch(/Target branch: trunk$/m);
	expect(text).toMatch(/Access: .*engineering App.*write access to Contents/);
	expect(text).toMatch(
		/Branch rule: .*"Software Factory".*"Factory \/ merge-eligibility" from the review App 22/,
	);
	expect(text).toMatch(/Switch: MERGE_ENABLED/);
	expect(text).toMatch(/Deployments: No workflow here looks like one/);
});

const allowing = (branch: string) =>
	level4.replace("}}}", `}}, pullRequests: {mergeInto: ${branch}}}`);

it("says first that the owner lets the factory merge, and how to stop that", () => {
	for (const files of [cloned, {}]) {
		const text = preview(files, allowing("trunk")) ?? "";
		expect(text.split("\n")[1]).toContain(
			"You let the factory merge into trunk by itself",
		);
		expect(text).toContain("set the switch below to false");
		expect(text).not.toContain("merges nothing");
	}
	expect(
		previewMerging({
			config: parseProjectConfig(allowing("trunk")),
			projectRoot: project(cloned),
		}),
	).toMatchObject({ isAllowed: true });
});

it("says that nothing is merged when the owner named another branch", () => {
	const text = preview(cloned, allowing("next"));
	expect(text).toContain(
		"merges nothing, because you let it merge into next, and that is not the default branch",
	);
	expect(text).toContain("set pullRequests.mergeInto to trunk");
});

it("speaks of the default branch when nothing shows its name", () => {
	expect(preview({})).toMatch(/Target branch: the default branch$/m);
});

const active = {
	isActive: true,
	requiredChecks: [{ name: "Factory / merge-eligibility", appId: 22 }],
	requiresUpToDate: false,
};
it.each([
	["missing", "It is missing"],
	["not-offered", "GitHub does not offer"],
	[{ ...active, isActive: false }, "It is turned off"],
	[{ ...active, requiredChecks: [] }, "It does not fit"],
	[{ ...active, requiresUpToDate: true }, "It does not fit"],
	[active, "It is on and fits"],
] as const)("says how the branch rule stands on GitHub: %j", (ruleset, words) => {
	const text = preview({}, level4, {
		defaultBranch: "main",
		ruleset: ruleset as CurrentResources["ruleset"],
	});
	expect(text).toMatch(/Target branch: main$/m);
	expect(text).toMatch(new RegExp(`Branch rule: .*${words}`));
});

const workflow = (on: string, job = "{ steps: [{ run: ./deploy.sh }] }") =>
	`name: Ship\non: ${on}\njobs: { go: ${job} }\n`;
it.each([
	["a push to any branch", workflow("push")],
	["a push to this branch", workflow("{ push: { branches: [trunk] } }")],
	["a pattern of branches", workflow("{ push: { branches: ['t*'] } }")],
	[
		"the end of other checks",
		workflow("{ workflow_run: { workflows: [CI] } }"),
	],
	[
		"all but some branches, and tags",
		workflow("{ push: { branches-ignore: [dev], tags: ['v*'] } }"),
	],
	[
		"a pull request that is closed",
		workflow("{ pull_request: { types: [closed] } }"),
	],
	[
		"an environment",
		workflow("[push]", "{ environment: production, steps: [{ run: x }] }"),
	],
])("warns that a merge can deploy: %s", (_, text) => {
	expect(preview({ ...cloned, ".github/workflows/ship.yml": text })).toMatch(
		/Deployments: A merge into trunk can start one.*: \.github\/workflows\/ship\.yml/,
	);
});
it.each([
	["another branch", workflow("{ push: { branches: [live] } }")],
	["tags only", workflow("{ push: { tags: ['v*'] } }")],
	["somebody starts it", workflow("workflow_dispatch")],
	["only tests", workflow("push", "{ steps: [{ run: npm test }] }")],
	[
		"every branch but this one",
		workflow("{ push: { branches-ignore: [trunk] } }"),
	],
	["a pull request that opens", workflow("pull_request")],
])("does not warn without a deployment after a merge: %s", (_, text) => {
	expect(preview({ ...cloned, ".github/workflows/ship.yml": text })).toContain(
		"No workflow here looks like one",
	);
});

it("names a workflow that it cannot read", () => {
	expect(preview({ ...cloned, ".github/workflows/ship.yml": "on: [" })).toMatch(
		/could not be read: \.github\/workflows\/ship\.yml/,
	);
});

it("works in a worktree, where .git is a file", () => {
	expect(preview({ ".git": "gitdir: /elsewhere\n" })).toMatch(
		/Target branch: the default branch$/m,
	);
});
