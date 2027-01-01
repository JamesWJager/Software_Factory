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
	// What the setup did counts for no test.
	world.github.requests.length = 0;
	return turn;
}
const untilPushed: Answer[] = [
	[/number/, "1"],
	[/after you edited it/, ""],
	...keepSaved,
	[/together with what I do/, "yes"],
];
const openRules: Answer = [/open it in your browser/, ""];

/** Makes the factory in use an earlier one, by default from before clearances. */
function fromBefore({ knowsLabel = false } = {}) {
	world.protectMain(false);
	const manifest = ".factory/installation.json";
	const { on, ...rest } = parse(world.read(workflow));
	on.pull_request_target.types = ["synchronize", "closed"];
	if (!knowsLabel) rest.jobs.decide.if = "always()";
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

/** What the guide sent to GitHub, without what it only read. */
const sent = () =>
	world.github.writes
		.filter(({ path }) => /\/(pulls|issues|actions)\//.test(`${path}/`))
		.map(({ method, path }) => `${method} ${path.split("/shop")[1]}`);
/** The one yes, and then the start of the test in step 7. */
const oneYes: Answer[] = [...untilPushed, test, later];
const mergeOne = (number = world.pull.number) => [
	"POST /pulls",
	`POST /issues/${number}/labels`,
	`PUT /pulls/${number}/merge`,
];

it("gets an update past the rule on one yes", async () => {
	await inUse();
	const opened = world.opened.length;
	const { ending, text } = await world.walk(...oneYes);
	expect(ending).toBe("finished");
	// The yes says what it includes.
	const [before = ""] = text.split("Should they go to main");
	expect(before).toContain("main takes changes only through pull requests");
	expect(before).toContain("skip-factory-review in your name");
	expect(before).toContain("without a review by the factory");
	expect(before).toContain("Merge the pull request into main");
	expect(text).toMatch(
		/together with what I do, including the label and the merge\?/,
	);
	expect(sent().slice(0, 3)).toEqual(mergeOne());
	expect(world.pull).toMatchObject({ merged: true, base: { ref: "main" } });
	// Nothing failed on the way, and nobody had to do anything on GitHub.
	expect(text).not.toContain("GH013");
	expect(text).not.toContain("! ");
	expect(world.opened).toHaveLength(opened);
	expect(world.github.rulesets[0]?.enforcement).toBe("active");
	expect(world.git("branch", "--show-current")).toBe("main");
	expect(world.git("rev-parse", "main")).toBe(
		world.git("rev-parse", "origin/main"),
	);
	expect(world.read(config)).toContain("PerTicket: 6");
	expect(world.git("show", "origin/main:.factory/config.yml")).toContain(
		"PerTicket: 6",
	);
});

it("says at step 6 what its one yes includes", async () => {
	await inUse();
	fromBefore({ knowsLabel: true });
	world.git("checkout", "--", config);
	const { text } = await world.walk([/number/, "1"], suggested, ...keepSaved, [
		/Should I do that, including the label and the merge\?/,
		"no",
	]);
	expect(text).toContain("skip-factory-review in your name");
	expect(text).toContain("Nothing was written");
	expect(sent()).toEqual([]);
	const again = await world.walk(
		[/number/, "1"],
		suggested,
		...keepSaved,
		[/Should I do that, including the label and the merge\?/, "yes"],
		test,
		later,
	);
	expect(again.ending).toBe("finished");
	expect(world.pull.merged).toBe(true);
});

it("adds the label only after the project's own checks have passed", async () => {
	await inUse();
	const order: string[] = [];
	let isDone = false;
	world.github.checksOf = () =>
		isDone ? [{ name: "ci" }] : [{ name: "ci", status: "in_progress" }];
	world.meanwhile.push(
		...Array.from({ length: 5 }, () => () => {
			order.push(`labels: ${world.pull.labels?.length}`);
		}),
		() => {
			isDone = true;
		},
	);
	const { ending } = await world.walk(...oneYes);
	expect(ending).toBe("finished");
	expect(order).toEqual(Array(5).fill("labels: 0"));
	expect(world.pull.merged).toBe(true);
});

it("waits for a check that the project requires before it adds the label", async () => {
	await inUse();
	world.protectMain(false);
	const change = (text: string) =>
		world.write(config, text.replace("PerTicket: 5", "PerTicket: 6"));
	world.git("checkout", "--", config);
	const required = world
		.read(config)
		.replace("checks:\n", "checks:\n  required:\n    - e2e\n");
	expect(required).toContain("e2e");
	world.write(config, required);
	world.commit("Require e2e", config);
	world.git("push", "-q", "origin", "main");
	change(required);
	world.protectMain();
	let isThere = false;
	world.github.checksOf = () => [
		{ name: "ci" },
		...(isThere ? [{ name: "e2e" }] : []),
	];
	world.meanwhile.push(
		() => {},
		() => {},
		() => {
			expect(world.pull.labels).toEqual([]);
			isThere = true;
		},
	);
	await world.walk(...untilPushed);
	expect(world.pull.merged).toBe(true);
});

it("neither labels nor merges when a check of the project failed", async () => {
	await inUse();
	world.github.checksOf = () => [{ name: "ci", conclusion: "failure" }];
	const { text } = await world.walk(...untilPushed);
	expect(text).toContain("failed: ci");
	expect(world.pull.labels).toEqual([]);
	expect(world.pull.merged).toBe(false);
	// It passes at the second try, and the person lets the guide finish.
	world.github.checksOf = () => [{ name: "ci" }];
	const again = await world.walk([/number/, "1"]);
	expect(again.text).toContain("Finish it for me");
	expect(world.pull.merged).toBe(true);
	expect(world.git("branch", "--show-current")).toBe("main");
});

it.each([
	[
		"it was taken off",
		"took the label off",
		() => {
			world.github.label(
				world.pull.number,
				"skip-factory-review",
				"owner",
				"unlabeled",
			);
		},
	],
	[
		"merges are paused",
		"Merges are paused",
		() => {
			world.decide(
				world.pull.number,
				"action_required",
				"Merges are paused",
				"paused",
			);
		},
	],
	[
		"somebody closed it",
		"closed the pull request",
		() => {
			world.pull.state = "closed";
		},
	],
	[
		"it points to another branch",
		"another branch",
		() => {
			world.pull.base.ref = "release";
		},
	],
])("does not merge after the label when %s", async (_when, reason, answer) => {
	await inUse();
	world.answerLabel = answer;
	const { ending, text } = await world.walk(...untilPushed);
	expect(ending).toBe("stopped");
	expect(text).toContain(reason);
	expect(world.pull.merged).toBe(false);
	expect(sent().filter((line) => line.endsWith("/merge"))).toEqual([]);
	// What is left to do is on the screen.
	expect(text).toContain("How do you want to go on?");
});

it("takes the label off again when somebody pushed to its branch", async () => {
	await inUse();
	world.answerLabel = (number) => {
		world.pushElsewhere(world.pull.head.ref);
		world.decide(number, "success");
	};
	const { text } = await world.walk(...untilPushed);
	expect(text).toContain("has commits that I did not make");
	expect(world.pull.labels).toEqual([]);
	expect(world.pull.merged).toBe(false);
	// It does not offer to merge them either.
	const again = await world.walk();
	expect(again.text).not.toContain("Finish it for me");
});

it("does not label what somebody pushed to its branch before", async () => {
	await inUse();
	world.meanwhile.push(() => world.pushElsewhere(world.pull.head.ref));
	const { text } = await world.walk(...untilPushed);
	expect(text).toContain("has commits that I did not make");
	expect(sent()).toEqual(["POST /pulls"]);
});

it("shows what is left when GitHub refuses the merge", async () => {
	await inUse();
	world.mergeRefusal = {
		status: 403,
		headers: {},
		body: {
			message:
				"refusing to allow an OAuth App to create or update workflow `x.yml` without `workflow` scope",
		},
	};
	const { text } = await world.walk(...untilPushed);
	expect(text).toContain("without `workflow` scope");
	expect(text).toContain("gh auth refresh");
	expect(text).toContain("The rule lets it through now");
	expect(text).not.toContain("choose skip-factory-review");
	expect(world.pull.labels).toHaveLength(1);
});

it("tries again when GitHub is not ready for the merge yet", async () => {
	await inUse();
	world.mergeRefusal = {
		status: 405,
		headers: {},
		body: {
			message: "Base branch was modified. Review and try the merge again.",
		},
	};
	world.answerLabel = (number) => {
		world.decide(number, "success");
		world.meanwhile.push(() => {
			world.mergeRefusal = undefined;
		});
	};
	const { ending } = await world.walk(...oneYes);
	expect(ending).toBe("finished");
	expect(world.pull.merged).toBe(true);
});

it("uses a way to merge that the project allows", async () => {
	await inUse();
	world.methods = ["rebase"];
	await world.walk(...untilPushed);
	expect(world.pull.merged).toBe(true);
});

it("does not lose its way when an answer of GitHub gets lost", async () => {
	await inUse();
	world.github.loseAnswerTo("POST", "/pulls");
	await world.walk(...untilPushed);
	expect(world.pull.merged).toBe(true);
});

it("leaves the merge to people when somebody else has to approve", async () => {
	await inUse();
	world.github.branchRules = [
		{
			type: "pull_request",
			ruleset_source_type: "Repository",
			parameters: { required_approving_review_count: 1 },
		},
	];
	const { text } = await world.walk(...untilPushed, openRules);
	expect(text).toContain("somebody else has to approve");
	expect(text).toMatch(/together with what I do\?/);
	expect(text).not.toContain("GH013");
	expect(text).toContain("choose skip-factory-review");
	expect(sent()).toEqual([]);
});

it("leaves a rule of the organization to people", async () => {
	await inUse();
	world.github.branchRules = [
		{
			type: "required_status_checks",
			ruleset_source_type: "Organization",
			parameters: {
				required_status_checks: [{ context: "Factory / merge-eligibility" }],
			},
		},
	];
	const { text } = await world.walk(...untilPushed, openRules);
	expect(text).toContain("comes from outside this repository");
	expect(sent()).toEqual([]);
});

it("wakes the factory up in a public repository, where no label reaches it", async () => {
	await inUse();
	world.repository.visibility = "public";
	const { ending } = await world.walk(...oneYes);
	expect(ending).toBe("finished");
	const [opened, labeled, started, merged] = sent();
	expect([opened, labeled, merged]).toEqual(mergeOne());
	expect(started).toBe(
		"POST /actions/workflows/software-factory.yml/dispatches",
	);
});

it("goes on with its pull request after an interruption", async () => {
	await inUse();
	world.answerLabel = () => {};
	const { text } = await world.walk(...untilPushed);
	expect(text).toContain("has not answered");
	world.answerLabel = (number) => world.decide(number, "success");
	const again = await world.walk([/number/, "1"]);
	expect(again.text).toContain("skip-factory-review in your name");
	expect(world.pull.merged).toBe(true);
	expect(again.text).toContain("your folder has it");
});

it("asks for itself when the rule came on after the yes", async () => {
	const turn = await inUse();
	turn("disabled");
	const answers: Answer[] = [
		...untilPushed.slice(0, -1),
		[
			/together with what I do\?/,
			() => {
				turn("active");
				return "yes";
			},
		],
		[/Should I do all of that/, "yes"],
	];
	const { text } = await world.walk(...answers);
	expect(text).toContain("skip-factory-review in your name");
	expect(world.pull.merged).toBe(true);
});

it("leads through the pull request by hand for somebody who says no to that", async () => {
	const turn = await inUse();
	turn("disabled");
	const { text } = await world.walk(
		...untilPushed.slice(0, -1),
		[
			/together with what I do\?/,
			() => {
				turn("active");
				return "yes";
			},
		],
		[/Should I do all of that/, "no"],
		openRules,
	);
	expect(text).toContain("choose skip-factory-review");
	expect(sent()).toEqual([]);
});

it("pushes directly for somebody whom the rule lets by", async () => {
	await inUse();
	world.protectMain(false);
	Object.assign(world.github.rulesets[0] ?? {}, {
		current_user_can_bypass: "always",
	});
	const { text } = await world.walk(...untilPushed);
	expect(text).toContain("pushed to main");
	expect(sent()).toEqual([]);
});

it("needs no label where another rule asks for pull requests", async () => {
	world.github.branchRules = [
		{ type: "pull_request", ruleset_source_type: "Repository" },
	];
	world.protectMain();
	const { ending, text } = await world.walk(
		...everything.slice(0, -4),
		[/Should I do that, including the merge\?/, "yes"],
		rule,
		test,
		later,
	);
	expect(ending).toBe("finished");
	expect(text).not.toContain("skip-factory-review in your name");
	expect(world.pull).toMatchObject({ merged: true, labels: [] });
	expect(world.published).toContain(workflow);
});

it.each([
	["private", false],
	["public", true],
])("shows how to add the label by hand in a %s repository", async (visibility, needsComment) => {
	await inUse();
	world.repository.visibility = visibility;
	world.answerLabel = () => {
		world.pull.labels = [];
	};
	const { text } = await world.walk(...untilPushed);
	expect(text).toContain("choose skip-factory-review");
	expect(text).toContain("Factory / merge-eligibility");
	expect(text).not.toContain("Disabled");
	// Where GitHub tells the factory nothing about a label, a comment wakes it up.
	expect(text.includes("Write any comment")).toBe(needsComment);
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
	expect(text).toContain("GitHub did not take a branch for the pull request");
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
	// The guide saw it coming, and no push had to fail first.
	expect(text).not.toContain("GitHub did not take it");
	expect(text).toContain("turn that rule off for a moment");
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
