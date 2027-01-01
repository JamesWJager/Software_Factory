import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { parse, stringify } from "yaml";
import { digest } from "../../../../packages/installation/src/index.js";
import {
	type Answer,
	claude,
	engineering,
	everything,
	files,
	GuideWorld,
	github,
	keepSaved,
	later,
	review,
	rule,
	suggested,
	test,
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

it("uses a pull request where a rule protects the default branch", async () => {
	world.protectMain();
	const answers = [suggested, github, ...engineering, ...review, ...claude];
	const { ending, text } = await world.walk(
		...answers,
		files,
		[/number/, "2"],
		[/open it in your browser/, ""],
		[
			/once it is merged/,
			() => {
				world.propose(world.git("branch", "--show-current"));
				return "";
			},
		],
	);
	// Not merged yet. The person stops for today.
	expect(ending).toBe("stopped");
	expect(text).toContain("GH013");
	expect(text).toContain("is not merged yet");
	const branch = world.git("branch", "--show-current");
	expect(branch).toMatch(/^software-factory-files-/);
	expect(world.git("rev-parse", "main")).toBe(
		world.git("rev-parse", "origin/main"),
	);
	world.squash(branch);

	const again = await world.walk(
		[/number/, "1"],
		suggested,
		rule,
		...keepSaved,
		test,
		later,
	);
	expect(again.ending).toBe("finished");
	expect(world.git("branch", "--show-current")).toBe("main");
	expect(world.published).toContain(workflow);
});

it("lets go of a pull request that somebody closed", async () => {
	world.protectMain();
	const { ending, text } = await world.walk(
		suggested,
		github,
		...engineering,
		...review,
		...claude,
		files,
		[/number/, "2"],
		[/open it in your browser/, ""],
		[
			/once it is merged/,
			() => {
				world.propose(world.git("branch", "--show-current"), "closed");
				return "";
			},
		],
		[/number/, "2"],
	);
	expect(ending).toBe("stopped");
	expect(text).toContain("Somebody closed the pull request");
	expect(world.git("branch", "--show-current")).toBe("main");
	const again = await world.walk(suggested, rule, ...keepSaved, [
		/Should I do that/,
		"no",
	]);
	expect(again.text).toContain("These are your choices from last time");
});

it("pushes nothing the person did while the guide waited", async () => {
	const { text } = await world.walk(
		suggested,
		github,
		...engineering,
		...review,
		...claude,
		[
			/Should I do that/,
			() => {
				world.git("switch", "-qc", "topic");
				world.write("wip.txt", "mine");
				world.commit("WIP", "wip.txt");
				return "yes";
			},
		],
		[
			/look again/,
			() => {
				world.git("branch", "-f", "main", "topic");
				world.git("switch", "-q", "main");
				world.git("rm", "-q", "wip.txt");
				world.git("commit", "-qm", "Undo");
				return "";
			},
		],
	);
	expect(text).toContain("Your project is on topic");
	// The two commits cancel out, but their history would be public.
	expect(text).toContain("commits of yours that are not on GitHub yet");
	expect(world.published).not.toContain(workflow);
	expect(world.git("log", "--format=%s", "origin/main")).toBe("Start");
});

const config = ".factory/config.yml";
/** A project in use: its rule is on, and a limit changed here. */
async function inUse() {
	await world.walk(...everything);
	const [ruleset] = world.github.rulesets;
	if (!ruleset) throw Error("No rule");
	const turn = (enforcement: "active" | "disabled") => {
		ruleset.enforcement = enforcement;
		world.protectMain(enforcement === "active");
		return "";
	};
	world.write(
		config,
		world.read(config).replace("PerTicket: 5", "PerTicket: 6"),
	);
	turn("active");
	return turn;
}
const untilPushed: Answer[] = [
	[/number/, "1"],
	[/after you edited it/, ""],
	...keepSaved,
	[/together with what I do/, "yes"],
];
const openRules: Answer = [/open it in your browser/, ""];

/** Makes the factory in use one from before clearances. */
function fromBefore() {
	world.protectMain(false);
	const manifest = ".factory/installation.json";
	const { on, ...rest } = parse(world.read(workflow));
	on.pull_request_target.types = ["synchronize", "closed"];
	rest.jobs.decide.if = "always()";
	const earlier = stringify({ on, ...rest });
	const change = world.read(config);
	world.git("checkout", "--", config);
	world.write(workflow, earlier);
	const record = JSON.parse(world.read(manifest));
	record.files[workflow].digest = digest(earlier);
	world.write(manifest, JSON.stringify(record));
	world.commit("Earlier", workflow, manifest);
	world.git("push", "-q", "origin", "main");
	world.write(config, change);
	world.protectMain();
}

it.each([
	["private", false],
	["public", true],
])("leads past the rule with the label once the factory knows it, in a %s repository", async (visibility, needsComment) => {
	await inUse();
	world.repository.visibility = visibility;
	const { ending, text } = await world.walk(
		...untilPushed,
		openRules,
		[
			/once it is merged/,
			() => {
				expect(world.shown.join("\n")).toContain("choose skip-factory-review");
				world.propose(world.git("branch", "--show-current"));
				return "";
			},
		],
		[
			/number/,
			() => {
				world.squash(world.git("branch", "--show-current"));
				return "1";
			},
		],
		test,
		later,
	);
	expect(ending).toBe("finished");
	expect(text).toContain("skip-factory-review");
	expect(text).toContain("Factory / merge-eligibility");
	// Where GitHub tells the factory nothing about a label, a comment wakes it up.
	expect(text.includes("Write any comment")).toBe(needsComment);
	// Nobody has to touch the rule.
	expect(text).not.toContain("Disabled");
	expect(text).not.toContain("is still off");
	expect(world.git("show", "origin/main:.factory/config.yml")).toContain(
		"PerTicket: 6",
	);
});

it("asks how to go on when GitHub takes no branch for the pull request either", async () => {
	await inUse();
	writeFileSync(
		join(world.origin, "hooks/update"),
		'#!/bin/sh\necho "GH013: Repository rule violations found" >&2; exit 1\n',
		{ mode: 0o755 },
	);
	const { ending, text } = await world.walk(...untilPushed, [/number/, "1"]);
	expect(ending).toBe("stopped");
	expect(text).toContain("GitHub refused that too");
	expect(text).toContain("What should I do?");
});

it("has the rule turned off for a push that it would refuse, and on again", async () => {
	const turn = await inUse();
	fromBefore();
	const { ending, text } = await world.walk(
		...untilPushed,
		files,
		openRules,
		[/look again/, () => turn("disabled")],
		openRules,
		// Somebody who only presses Enter is asked again.
		[/look again/, ""],
		openRules,
		[/look again/, () => turn("active")],
		test,
		later,
	);
	expect(ending).toBe("finished");
	expect(text).toContain("It refuses these files");
	expect(text).not.toContain("Use a pull request instead");
	expect(text).toContain("After this update, a label will be enough");
	expect(text).toContain("is still off. Turn it on again");
	expect(text).toContain("is on, so nobody can merge before");
	expect(text).not.toContain("set it to Active and press");
	expect(elsewhere()).toEqual([]);
	expect(world.git("show", "origin/main:.factory/config.yml")).toContain(
		"PerTicket: 6",
	);
});

it("says how to merge its pull request while the rule holds it back", async () => {
	const turn = await inUse();
	fromBefore();
	Object.assign(world.github.rulesets[0] ?? {}, { enforcement: "disabled" });
	// Another rule of the project takes only pull requests.
	await world.walk(...untilPushed, files, [/number/, "2"], openRules);
	const branch = world.git("branch", "--show-current");
	world.propose(branch);
	turn("active");
	const { ending, text } = await world.walk(
		openRules,
		[
			/number/,
			() => {
				turn("disabled");
				world.squash(branch);
				return "1";
			},
		],
		openRules,
		[/look again/, () => turn("active")],
	);
	expect(ending).toBe("stopped");
	expect(text).toContain("GitHub does not let you merge this one");
	expect(text).toContain("The pull request is merged");
	expect(text).toContain("is still off. Turn it on again");
});

/** Walks until GitHub refuses the push, and the guide asks how to go on. */
const untilRefused: Answer[] = [
	suggested,
	github,
	...engineering,
	...review,
	...claude,
	files,
];
const elsewhere = () => {
	const branches = world.git("ls-remote", "--heads", "origin").split("\n");
	return branches.filter((line) => line && !line.endsWith("refs/heads/main"));
};

it("takes no work along that began while it asked how to go on", async () => {
	world.protectMain();
	const { text } = await world.walk(...untilRefused, [
		/number/,
		() => {
			world.write("plan.txt", "mine");
			world.commit("My work", "plan.txt");
			world.git("switch", "-qc", "topic");
			return "2";
		},
	]);
	expect(text).toContain("Your project is on topic");
	expect(elsewhere()).toEqual([]);
	expect(world.git("log", "-1", "--format=%s", "main")).toBe("My work");
	world.git("switch", "-q", "main");
	const again = await world.walk();
	expect(again.text).toContain("commits of yours that are not on GitHub yet");
	expect(elsewhere()).toEqual([]);
});

it("says so when somebody worked on in the branch of its pull request", async () => {
	world.protectMain();
	await world.walk(
		...untilRefused,
		[/number/, "2"],
		[/open it in your browser/, ""],
	);
	const branch = world.git("branch", "--show-current");
	world.squash(branch);
	world.write("feature.txt", "mine");
	world.commit("Feature", "feature.txt");
	const { text } = await world.walk();
	expect(text).toContain(`${branch} has commits that I did not make`);
	expect(world.git("show", `${branch}:feature.txt`)).toBe("mine");
});

it("asks about an edit to the guidance it once wrote", async () => {
	world.git("rm", "-qr", ".");
	world.write("README.md", "# New");
	world.commit("New", ".");
	world.git("push", "-q", "origin", "main");
	await world.walk(...everything);
	world.write("AGENTS.md", "mine");
	world.commit("Private", "AGENTS.md");
	world.write("AGENTS.md", "mine too");
	const { text } = await world.walk([/number/, "1"], suggested, ...keepSaved, [
		/together with what I do/,
		"no",
	]);
	expect(text).toContain('The commit "Private"');
	expect(text).toMatch(/not on GitHub yet:\nAGENTS\.md/);
	expect(world.git("show", "origin/main:AGENTS.md")).not.toContain("mine");
});

it("goes on when the person made the commit themselves", async () => {
	world.refuseCommits(true);
	const { ending } = await world.walk(
		...untilRefused,
		[
			/try again/,
			() => {
				world.refuseCommits(false);
				world.commit("chore: set up the factory", ".");
				return "";
			},
		],
		[/together with what I do/, "yes"],
		rule,
		test,
		later,
	);
	expect(ending).toBe("finished");
	expect(world.git("log", "-1", "--format=%s", "origin/main")).toBe(
		"chore: set up the factory",
	);
});

it("asks before it pushes a change to the configuration", async () => {
	await world.walk(...everything);
	const file = ".factory/config.yml";
	world.write(file, world.read(file).replace("PerTicket: 5", "PerTicket: 500"));
	const { ending, text } = await world.walk(
		[/number/, "1"],
		[/after you edited it/, ""],
		...keepSaved,
		[/together with what I do/, "no"],
	);
	expect(ending).toBe("stopped");
	expect(text).toContain("not on GitHub yet");
	expect(world.git("show", `origin/main:${file}`)).toContain("PerTicket: 5\n");
});

it("starts a new project with guidance, and commits that too", async () => {
	world.git("rm", "-qr", ".");
	world.write("README.md", "# New");
	world.commit("New", ".");
	world.git("push", "-q", "origin", "main");
	const { ending } = await world.walk(...everything);
	expect(ending).toBe("finished");
	expect(world.published).toContain("AGENTS.md");
	expect(world.git("status", "--porcelain")).toBe("");
});

it("notices files that Git would leave out", async () => {
	world.write(".gitignore", "*.lock\n");
	world.commit("Ignore", ".gitignore");
	world.git("push", "-q", "origin", "main");
	const { text } = await world.walk(
		suggested,
		github,
		...engineering,
		...review,
		...claude,
		[
			/look again/,
			() => {
				world.write(".gitignore", "");
				world.commit("Take all", ".gitignore");
				world.git("push", "-q", "origin", "main");
				return "";
			},
		],
		files,
	);
	expect(text).toContain("Git ignores .factory/factory.lock");
	expect(world.published).toContain(".factory/factory.lock");
});

it("brings an outdated folder up to date before it plans anything", async () => {
	const start = world.git("rev-parse", "HEAD");
	world.write("new.txt", "new");
	world.git("add", "-A");
	world.git("commit", "-qm", "Later");
	world.git("push", "-q", "origin", "main");
	world.git("reset", "-q", "--hard", start);
	const { text } = await world.walk([/git pull/, "yes"]);
	expect(text).toContain("1 commit behind");
	expect(world.has("new.txt")).toBe(true);
});

it("keeps unfinished work and other branches out of its commit", async () => {
	world.write("draft.txt", "mine");
	world.git("switch", "-qc", "topic");
	const { text } = await world.walk(
		[
			/look again/,
			() => {
				world.git("switch", "-q", "main");
				return "";
			},
		],
		[
			/look again/,
			() => {
				world.git("add", "-A");
				world.git("commit", "-qm", "Mine");
				return "";
			},
		],
		[
			/look again/,
			() => {
				world.git("push", "-q", "origin", "main");
				return "";
			},
		],
		suggested,
	);
	expect(text).toContain("Your project is on topic");
	expect(text).toContain("not in a commit: draft.txt");
	expect(text).toContain("not on GitHub yet");
	expect(text).toContain("clean and up to date");
});
