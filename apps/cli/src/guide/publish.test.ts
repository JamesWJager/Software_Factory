import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { parse, stringify } from "yaml";
import { digest } from "../../../../packages/installation/src/index.js";
import {
	type Answer,
	again,
	claude,
	engineering,
	everything,
	files,
	GuideWorld,
	github,
	keepSaved,
	later,
	openPage,
	pick,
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
		[/What should I do/, "Use a pull request"],
		openPage,
		[
			/come back here/,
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

	const second = await world.walk(
		again,
		suggested,
		rule,
		...keepSaved,
		test,
		later,
	);
	expect(second.ending).toBe("finished");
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
		[/What should I do/, "Use a pull request"],
		openPage,
		[
			/come back here/,
			() => {
				world.propose(world.git("branch", "--show-current"), "closed");
				return "";
			},
		],
		pick("Forget it"),
	);
	expect(ending).toBe("stopped");
	expect(text).toContain("Somebody closed the pull request");
	expect(world.git("branch", "--show-current")).toBe("main");
	const second = await world.walk(suggested, rule, ...keepSaved, [
		/Should I do that/,
		"no",
	]);
	expect(second.text).toContain("These are your choices from last time");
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
			/come back here/,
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
	again,
	[/Do these choices fit/, ""],
	...keepSaved,
	[/together with what I do/, "yes"],
];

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
	const { text } = await world.walk(again, suggested, ...keepSaved, [
		/Should I do that, including the label and the merge\?/,
		"no",
	]);
	expect(text).toContain("skip-factory-review in your name");
	expect(text).toContain("Nothing was written");
	expect(sent()).toEqual([]);
	const second = await world.walk(
		again,
		suggested,
		...keepSaved,
		[/Should I do that, including the label and the merge\?/, "yes"],
		test,
		later,
	);
	expect(second.ending).toBe("finished");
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
	const second = await world.walk(pick("Finish it"));
	expect(second.text).toContain("Finish it for me");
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
	const second = await world.walk();
	expect(second.text).not.toContain("Finish it for me");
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
	// The guide goes on with the sign-in it started with.
	expect(text).toContain("start me again");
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
	const { text } = await world.walk(...untilPushed, openPage);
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
	const { text } = await world.walk(...untilPushed, openPage);
	expect(text).toContain("comes from outside this repository");
	expect(sent()).toEqual([]);
});

it("wakes the factory up in a public repository, where no label reaches it", async () => {
	await inUse();
	world.repository.visibility = "public";
	const { ending, text } = await world.walk(...oneYes);
	expect(ending).toBe("finished");
	// It can go on with tickets then, so the yes covers that too.
	expect(text.split("Should they go to main")[0]).toContain(
		"goes on with tickets that are already approved",
	);
	const [opened, labeled, started, merged] = sent();
	expect([opened, labeled, merged]).toEqual(mergeOne());
	expect(started).toBe(
		"POST /actions/workflows/software-factory.yml/dispatches",
	);
});

it("names the tickets that go on when it starts the factory to finish its pull request", async () => {
	await inUse();
	world.repository.visibility = "public";
	// Somebody stops it here, and approves a ticket before the next start.
	world.github.checksOf = () => [{ name: "ci", conclusion: "failure" }];
	await world.walk(...untilPushed);
	world.github.checksOf = () => [{ name: "ci" }];
	world.github.addIssue(50, { labels: [{ name: "ready-for-agent" }] });
	const { text } = await world.walk(pick("Finish it"));
	const [before = ""] = text.split("How do you want to go on?");
	expect(before).toContain("already approved");
	expect(before).toMatch(/costs money: #50/);
	expect(world.pull.merged).toBe(true);
});

it.each([
	[
		"the switch",
		"The factory is turned off",
		() => world.github.variables.put("FACTORY_ENABLED", "false"),
	],
	[
		"its workflow",
		"The workflow of the factory is turned off",
		() =>
			world.github.workflows.push({
				path: workflow,
				state: "disabled_manually",
			}),
	],
])("adds no label while the factory is off by %s", async (_, reason, turnOff) => {
	const turn = await inUse();
	turnOff();
	const { text } = await world.walk(
		...untilPushed,
		openPage,
		[/come back here/, () => turn("disabled")],
		openPage,
		[/come back here/, () => turn("active")],
	);
	expect(text).toContain(reason);
	expect(text).not.toContain("Your version of the factory");
	expect(sent()).toEqual([]);
	expect(world.published).toContain(config);
	expect(world.github.rulesets[0]?.enforcement).toBe("active");
});

it("goes on with its pull request after an interruption", async () => {
	await inUse();
	world.answerLabel = () => {};
	const { text } = await world.walk(...untilPushed);
	expect(text).toContain("has not answered");
	expect(text).toContain("while the variable FACTORY_ENABLED is not true");
	world.answerLabel = (number) => world.decide(number, "success");
	const second = await world.walk(pick("Finish it"));
	expect(second.text).toContain("skip-factory-review in your name");
	expect(world.pull.merged).toBe(true);
	expect(second.text).toContain("your folder has it");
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

it("pushes nothing for somebody who says no to that", async () => {
	const turn = await inUse();
	turn("disabled");
	const { ending, text } = await world.walk(
		...untilPushed.slice(0, -1),
		[
			/together with what I do\?/,
			() => {
				turn("active");
				return "yes";
			},
		],
		[/Should I do all of that/, "no"],
	);
	expect(ending).toBe("stopped");
	expect(text).toContain("Nothing was pushed");
	expect(elsewhere()).toEqual([]);
	expect(world.git("branch", "--show-current")).toBe("main");
	expect(sent()).toEqual([]);
});

it("waits for a late check that a rule or the project names", async () => {
	await inUse();
	world.github.branchRules = [
		{
			type: "required_status_checks",
			ruleset_source_type: "Repository",
			parameters: { required_status_checks: [{ context: "jenkins" }] },
		},
	];
	let isThere = false;
	world.github.checksOf = () => (isThere ? [{ name: "jenkins" }] : []);
	world.meanwhile.push(...Array(20).fill(() => {}), () => {
		expect(world.pull.labels).toEqual([]);
		isThere = true;
	});
	await world.walk(...untilPushed);
	expect(world.pull.merged).toBe(true);

	// The project names a workflow, and its first check takes a while.
	world.github.pulls.clear();
	world.github.branchRules = [];
	world.write(
		config,
		world.read(config).replace("PerTicket: 6", "PerTicket: 7"),
	);
	let isStarted = false;
	world.github.checksOf = () =>
		isStarted ? [{ name: "ci", conclusion: "failure" }] : [];
	world.meanwhile.push(...Array(8).fill(() => {}), () => {
		isStarted = true;
	});
	const { text } = await world.walk(...untilPushed);
	expect(text).toContain("failed: ci");
	expect(world.pull.labels).toEqual([]);
});

it("does not merge when a check fails after the label", async () => {
	await inUse();
	world.answerLabel = (number) => {
		world.decide(number, "success");
		world.github.checksOf = () => [{ name: "late", conclusion: "failure" }];
	};
	const { text } = await world.walk(...untilPushed);
	expect(text).toContain("failed: late");
	expect(world.pull.merged).toBe(false);
});

it("goes on after the connection was gone for a while", async () => {
	await inUse();
	let isGone = false;
	const { transport } = world.github;
	Object.assign(world.github, {
		transport: async (request: Parameters<typeof transport>[0]) => {
			if (isGone) throw Error("socket hang up");
			return transport(request);
		},
	});
	world.meanwhile.push(
		() => {
			isGone = true;
		},
		// Each look tries four times by itself.
		...Array(8).fill(() => {}),
		() => {
			isGone = false;
		},
	);
	const { text } = await world.walk(...untilPushed);
	expect(text).toContain("your folder has it");
	expect(world.pull.merged).toBe(true);

	// It is gone for longer, and the person is asked.
	world.github.pulls.clear();
	world.write(
		config,
		world.read(config).replace("PerTicket: 6", "PerTicket: 7"),
	);
	world.meanwhile.push(() => {
		isGone = true;
	});
	const longer = await world.walk(
		...untilPushed,
		[
			/Should I look again/,
			() => {
				isGone = false;
				return "";
			},
		],
		pick("Finish it"),
	);
	expect(longer.text).toContain("your folder has it");
});

it("keeps waiting while the factory itself still waits for a check", async () => {
	await inUse();
	world.answerLabel = (number) => {
		world.decide(number, "action_required", "Waiting", "waiting");
		world.meanwhile.push(
			() => {},
			() => world.decide(number, "success"),
		);
	};
	await world.walk(...untilPushed);
	expect(world.pull.merged).toBe(true);
});

it("goes by the review App, and by its answer to this label", async () => {
	await inUse();
	world.answerLabel = () => {};
	await world.walk(...untilPushed);
	// The label is there. Another App says that all is well.
	world.answerLabel = (number) => {
		world.decide(number, "success", "Mine");
		Object.assign(world.github.checkRuns.at(-1) ?? {}, { app: { id: 5 } });
		world.meanwhile.push(
			() => {
				expect(world.pull.merged).toBe(false);
				// The factory takes back what the earlier label gave.
				world.decide(number, "failure", "Not any more", "withdrawn");
			},
			() => world.decide(number, "success"),
		);
	};
	world.github.requests.length = 0;
	await world.walk(pick("Finish it"));
	expect(world.pull.merged).toBe(true);
	const { number } = world.pull;
	// GitHub reports only a label that is new.
	expect(sent()).toEqual([
		`DELETE /issues/${number}/labels/skip-factory-review`,
		`POST /issues/${number}/labels`,
		`PUT /pulls/${number}/merge`,
	]);
});

it("offers to finish only what it made itself", async () => {
	await inUse();
	world.answerLabel = () => {};
	await world.walk(...untilPushed);
	const branch = world.git("branch", "--show-current");
	// The person adds a commit to the same files, also on GitHub.
	world.write(config, `${world.read(config)}# Mine\n`);
	world.commit("Mine", config);
	world.git("push", "-q", "origin", branch);
	const { text } = await world.walk();
	expect(text).toContain("How do you want to go on?");
	expect(text).not.toContain("Finish it for me");

	// Or gives a branch with other work such a name.
	world.write("feature.txt", "mine");
	world.commit("Feature", "feature.txt");
	const name = `software-factory-files-${world.git("rev-parse", "HEAD").slice(0, 12)}`;
	world.git("switch", "-qc", name);
	world.git("push", "-q", "origin", name);
	const other = await world.walk();
	expect(other.text).toContain("How do you want to go on?");
	expect(other.text).not.toContain("Finish it for me");
});

it("asks about a commit that came while it asked about another one", async () => {
	await inUse();
	world.commit("My limit", config);
	const { text } = await world.walk(
		...untilPushed.slice(0, -1),
		[
			/together with what I do/,
			() => {
				world.write(config, `${world.read(config)}# Mine\n`);
				world.commit("My note", config);
				return "yes";
			},
		],
		[
			/together with what I do/,
			() => {
				world.write("feature.txt", "mine");
				world.commit("Feature", "feature.txt");
				return "yes";
			},
		],
	);
	expect(text).toContain("commits of yours that are not on GitHub yet");
	expect(elsewhere()).toEqual([]);
	expect(sent()).toEqual([]);
});

it("keeps work that began on the default branch while it waited", async () => {
	await inUse();
	world.answerLabel = (number) => {
		const branch = world.git("branch", "--show-current");
		world.git("switch", "-q", "main");
		world.write("feature.txt", "mine");
		world.commit("Feature", "feature.txt");
		world.git("switch", "-q", branch);
		world.decide(number, "success");
	};
	const { text } = await world.walk(...untilPushed);
	expect(world.pull.merged).toBe(true);
	expect(text).toContain("git pull --rebase origin main");
	expect(world.git("show", "main:feature.txt")).toBe("mine");
});

it("merges the way that the rules allow", async () => {
	await inUse();
	world.github.branchRules = [
		{
			type: "pull_request",
			ruleset_source_type: "Repository",
			parameters: { allowed_merge_methods: ["rebase"] },
		},
	];
	await world.walk(...untilPushed);
	const merge = world.github.writes.find(({ path }) => path.endsWith("/merge"));
	expect(merge?.body).toMatchObject({ merge_method: "rebase" });
});

it("leaves a merge queue to people", async () => {
	await inUse();
	world.github.branchRules = [
		{ type: "merge_queue", ruleset_source_type: "Repository" },
	];
	const { text } = await world.walk(...untilPushed, openPage);
	expect(text).toContain("merge queue");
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
	const { ending, text } = await world.walk(...untilPushed, pick("Try again"));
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
		openPage,
		[/come back here/, () => turn("disabled")],
		openPage,
		// Somebody who only presses Enter is asked again.
		[/come back here/, ""],
		openPage,
		[/come back here/, () => turn("active")],
		test,
		later,
	);
	expect(ending).toBe("finished");
	// It looked like going in a circle, so it says first that this is right.
	const [beforeYes = ""] = text.split("Should they go to main");
	expect(beforeYes).toContain("that is how it should be");
	expect(beforeYes).toMatch(
		/Part 1: You turn[\s\S]*Part 3: You turn the rule on/,
	);
	expect(text).toMatch(
		/Part 1 of 3: Turn[\s\S]*Part 2 of 3[\s\S]*Part 3 of 3: Turn/,
	);
	// The guide saw it coming, and no push had to fail first.
	expect(text).not.toContain("GitHub did not take it");
	expect(text).toContain("I looked again, and it is still the same");
	expect(text).not.toContain("Use a pull request instead");
	expect(text).toContain("After this update, a label will be enough");
	expect(text).toContain("on again. It was off only for the factory's files");
	expect(text).toContain("is on, so nobody can merge before");
	expect(text).not.toContain("set it to Active and press");
	expect(elsewhere()).toEqual([]);
	expect(world.git("show", "origin/main:.factory/config.yml")).toContain(
		"PerTicket: 6",
	);
});

it.each([
	["says that the rule is still off", "disabled"],
	["says nothing about a rule that is on", "active"],
] as const)("%s when somebody stops in between", async (_name, state) => {
	const turn = await inUse();
	fromBefore();
	const { ending, text } = await world.walk(
		...untilPushed,
		files,
		openPage,
		[/come back here/, () => turn(state)],
		openPage,
	);
	expect(ending).toBe("stopped");
	expect(text.includes("is still off, because you turned it off")).toBe(
		state === "disabled",
	);
});

it("says how to merge its pull request while the rule holds it back", async () => {
	const turn = await inUse();
	fromBefore();
	Object.assign(world.github.rulesets[0] ?? {}, { enforcement: "disabled" });
	// Another rule of the project takes only pull requests.
	await world.walk(
		...untilPushed,
		files,
		[/What should I do/, "Use a pull request"],
		openPage,
	);
	const branch = world.git("branch", "--show-current");
	world.propose(branch);
	turn("active");
	const { ending, text } = await world.walk(
		openPage,
		[
			/come back here/,
			() => {
				turn("disabled");
				world.squash(branch);
				return "Look again";
			},
		],
		openPage,
		[/come back here/, () => turn("active")],
	);
	expect(ending).toBe("stopped");
	expect(text).toContain("GitHub does not let you merge this one");
	expect(text).toContain("The pull request is merged");
	expect(text).toContain("on again. It was off only for the factory's files");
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
		/What should I do/,
		() => {
			world.write("plan.txt", "mine");
			world.commit("My work", "plan.txt");
			world.git("switch", "-qc", "topic");
			return "Use a pull request";
		},
	]);
	expect(text).toContain("Your project is on topic");
	expect(elsewhere()).toEqual([]);
	expect(world.git("log", "-1", "--format=%s", "main")).toBe("My work");
	world.git("switch", "-q", "main");
	const second = await world.walk();
	expect(second.text).toContain("commits of yours that are not on GitHub yet");
	expect(elsewhere()).toEqual([]);
});

it("says so when somebody worked on in the branch of its pull request", async () => {
	world.protectMain();
	await world.walk(
		...untilRefused,
		[/What should I do/, "Use a pull request"],
		openPage,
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
	const { text } = await world.walk(again, suggested, ...keepSaved, [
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
			/Fix that in your project/,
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
		again,
		[/Do these choices fit/, ""],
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
			/come back here/,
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
			/come back here/,
			() => {
				world.git("switch", "-q", "main");
				return "";
			},
		],
		[
			/come back here/,
			() => {
				world.git("add", "-A");
				world.git("commit", "-qm", "Mine");
				return "";
			},
		],
		[
			/come back here/,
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
