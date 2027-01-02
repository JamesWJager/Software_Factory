import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { switches } from "../../../../packages/switches/src/index.js";
import {
	type Answer,
	beforeLastStep,
	claude,
	comeBack,
	engineering,
	everything,
	files,
	GuideWorld,
	github,
	later,
	openPage,
	pick,
	suggested,
	test,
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

const create: Answer = [/create this ticket/, "yes"];
const tickets = () => [...world.github.issues.values()];
const made = () => tickets().at(-1)?.number ?? 0;
/** The guide waits once for the test run of the factory, before any ticket. */
const testRun = () => {};

it("leads from the setup to a ticket that worked and an active rule", async () => {
	const enforcement = () => world.github.rulesets[0]?.enforcement;
	world.meanwhile.push(
		testRun,
		() => world.move(made(), "in-progress"),
		() => world.move(made(), "in-review"),
		() => world.move(made(), "needs-rework"),
		() => {
			world.deliver(made());
			const ours = world.github.pulls.get(900 + made());
			if (!ours) throw Error("No pull request");
			world.github.pulls.set(999, {
				...ours,
				number: 999,
				head: { ...ours.head, repo: { full_name: "evil/shop" } },
			});
			world.move(made(), "needs-approval");
		},
		() => world.move(made(), "ready-to-merge"),
		() => world.move(made(), "verifying"),
		() => world.complete(made()),
	);
	const { ending, text } = await world.walk(
		...beforeLastStep,
		pick("Start a small ticket that I suggest"),
		[
			/create this ticket/,
			() => {
				expect(tickets()).toEqual([]);
				return "yes";
			},
		],
		[
			/turn the rule .* on now/,
			() => {
				// No other yes did it.
				expect(enforcement()).toBe("disabled");
				return "yes";
			},
		],
	);
	expect(ending).toBe("finished");
	expect(text).toContain("up to $5 of AI for this ticket");
	expect(text).toContain("no more than $25 in a month");
	expect(text).not.toContain("everybody can read it");
	for (const news of [
		"An agent writes",
		"The factory checks the change",
		"the agent corrects it",
		"approve it in a review here. Then write any comment",
		"merge it here",
		"It is merged",
	])
		expect(text).toContain(news);
	// A stranger can give a branch of a fork the same name.
	const page = `https://github.com/acme/shop/pull/${900 + made()}`;
	expect(text).not.toContain("/pull/999");
	expect(text.split(page)).toHaveLength(3);
	expect(tickets()).toMatchObject([
		{
			title: "Add a README",
			body: expect.stringContaining("## Acceptance criteria\n\n- [ ] "),
		},
	]);
	expect(enforcement()).toBe("active");
	expect(text).toContain("Nothing is left to do");
});

it("never takes one yes for another: the files, the ticket, its merge and the rule", async () => {
	// The project takes only pull requests, so the guide merges its own files.
	world.github.branchRules = [
		{ type: "pull_request", ruleset_source_type: "Repository" },
	];
	world.protectMain();
	const merges = () =>
		world.github.requests
			.filter(({ method, path }) => method === "PUT" && /merge$/.test(path))
			.map(({ path }) => path);
	const setUp = [
		...everything.slice(0, -4),
		[/Should I do that, including the merge\?/, "yes"],
		...everything.slice(-3, -1),
	] as Answer[];
	const { ending } = await world.walk(
		...setUp,
		pick("Start a small ticket that I suggest"),
		[/create this ticket/, "no"],
		later,
	);
	expect(ending).toBe("finished");
	const own = [expect.stringMatching(/\/pulls\/\d+\/merge$/)];
	expect(merges()).toEqual(own);
	expect(tickets()).toEqual([]);
	expect(world.github.rulesets[0]?.enforcement).toBe("disabled");

	world.meanwhile.push(
		() => {
			world.deliver(made());
			world.move(made(), "ready-to-merge");
		},
		// The guide only shows that one. A person merges it.
		() => {
			expect(merges()).toEqual(own);
			world.complete(made());
		},
	);
	const second = await world.walk(
		comeBack,
		pick("Start a small ticket that I suggest"),
		create,
		[/turn the rule .* on now/, "no"],
	);
	expect(second.ending).toBe("finished");
	expect(merges()).toEqual(own);
	expect(world.github.rulesets[0]?.enforcement).toBe("disabled");
});

it("creates nothing without a yes", async () => {
	const { ending, text } = await world.walk(
		...beforeLastStep,
		pick("Start a small ticket that I suggest"),
		[/create this ticket/, "no"],
		later,
	);
	expect(ending).toBe("finished");
	expect(tickets()).toEqual([]);
	expect(text).toContain("Start with one small ticket");
	expect(text).toContain("After that, I offer you the merge rule");
});

it("lets somebody stop, and goes on where the ticket is by then", async () => {
	world.meanwhile.push(testRun, () => {
		throw new Error("The window was closed");
	});
	await expect(
		world.walk(
			...beforeLastStep,
			pick("Start a small ticket that I suggest"),
			create,
		),
	).rejects.toThrow("window was closed");
	expect(tickets()).toMatchObject([{ labels: [{ name: "ready-for-agent" }] }]);

	world.move(made(), "needs-info");
	// Labels like this one are also on things that are not the factory's.
	const asking = { labels: [{ name: "needs-info" }] };
	world.github.addIssue(3, asking);
	world.github.addIssue(4, { ...asking, pull_request: {} });
	const first = tickets()[0]?.number ?? 0;
	world.meanwhile.push(
		() => world.move(first, "in-progress"),
		() => world.complete(first),
	);
	const { text } = await world.walk(comeBack, pick("Follow #"), [
		/turn the rule .* on now/,
		"no",
	]);
	expect(text).toContain(`approved or under way already: #${first}.`);
	expect(text).toContain("The factory has a question");
	expect(text).toContain(`Ticket #${first} is done`);
});

it("asks for no merge that somebody did already", async () => {
	await world.walk(...everything);
	world.github.addIssue(5, { labels: [{ name: "ready-to-merge" }] });
	world.deliver(5, { merged: true });
	const { text } = await world.walk(comeBack, pick("Follow #"));
	expect(text).toContain("It is merged, but the factory has not noticed yet");
	expect(text).not.toContain("merge it here");
});

it("finds a ticket again that needs the person", async () => {
	await world.walk(...everything);
	world.github.addIssue(5);
	world.github.label(5, "ready-for-agent", "owner");
	world.move(5, "ready-for-human");
	// This one was never the factory's.
	world.github.addIssue(6, { labels: [{ name: "ready-for-human" }] });
	const { text } = await world.walk(comeBack, pick("Follow #"));
	expect(text).toContain("approved or under way already: #5.");
	expect(text).toContain("needs you to take over");
});

it("keeps looking while GitHub does not answer, but not for ever", async () => {
	await world.walk(...everything);
	world.github.addIssue(5, { labels: [{ name: "ready-for-agent" }] });
	let isAway = false;
	const gone = () => ({ status: 502, headers: {}, body: undefined });
	const answer = world.machine.github;
	world.machine.github = async (request) => (isAway ? gone() : answer(request));
	world.meanwhile.push(
		() => {
			isAway = true;
		},
		...Array(20).fill(() => {}),
		() => {
			isAway = false;
			world.move(5, "blocked");
		},
	);
	const { text, ending } = await world.walk(comeBack, pick("Follow #"));
	expect(ending).toBe("finished");
	expect(text).toContain("It waits until another ticket is done");
	expect(text).toContain("Nothing has changed for 2 hours");
	expect(text).toContain("When ticket #5 is done, start this guide again");
});

it("says so when a person closes the ticket before the factory is done", async () => {
	await world.walk(...everything);
	world.github.addIssue(5, { labels: [{ name: "in-progress" }] });
	world.meanwhile.push(() => world.github.close(5, "owner"));
	const { text } = await world.walk(comeBack, pick("Follow #"));
	expect(text).toContain("Somebody closed ticket #5 as completed");

	world.github.addIssue(6, { labels: [{ name: "in-progress" }] });
	world.meanwhile.push(() => world.github.issues.delete(6));
	const gone = await world.walk(comeBack, pick("Follow #"));
	expect(gone.ending).toBe("finished");
	expect(gone.text).toContain("Ticket #6 is gone");
});

it("stops when somebody closes the ticket", async () => {
	await world.walk(...everything);
	world.github.addIssue(5, { labels: [{ name: "in-progress" }] });
	world.meanwhile.push(() => {
		world.github.close(5, "owner");
		Object.assign(world.github.issues.get(5) ?? {}, {
			state_reason: "not_planned",
		});
	});
	const { text } = await world.walk(comeBack, pick("Follow #"));
	expect(text).toContain("Somebody closed ticket #5 before it was done");
});

it("writes down a ticket of the person's own", async () => {
	world.repository.visibility = "public";
	world.write("README.md", "Shop");
	world.write(".github/CONTRIBUTING.md", "Welcome");
	world.git("add", "-A");
	world.git("commit", "-qm", "Words");
	world.git("push", "-q", "origin", "main");
	const { text } = await world.walk(
		...beforeLastStep,
		// Both files of the suggestions are there, so it suggests none.
		pick("Start a small ticket of your own"),
		[/What should be different/, " "],
		[/What should be different/, "The start page says when we are open"],
		[/How can anybody see/, "The hours are below the title"],
		[/another point/, "They are right on a phone too"],
		[/another point/, ""],
		[/anything else/, "We open at 9"],
		create,
	);
	expect(text).toContain("needs a few words");
	expect(text).toContain("everybody can read it");
	expect(tickets()).toMatchObject([
		{
			title: "The start page says when we are open",
			body: "We open at 9\n\n## Acceptance criteria\n\n- [ ] The hours are below the title\n- [ ] They are right on a phone too",
			labels: [{ name: "ready-for-agent" }],
		},
	]);
});

it("starts a ticket that is there, in the words the person read", async () => {
	await world.walk(...everything);
	const { github } = world;
	const labels = [{ name: "bug" }];
	github.addIssue(7, { title: "First words", labels });
	github.addIssue(8, { state: "closed" });
	const change = (title: string) =>
		Object.assign(github.issues.get(7) ?? {}, { title });
	const { text } = await world.walk(
		comeBack,
		pick("Start a ticket that is on GitHub"),
		[/Which ticket/, "8"],
		[/Which ticket/, "70"],
		[/Which ticket/, "#7"],
		[
			/factory start on #7/,
			() => {
				change("Second words");
				return "yes";
			},
		],
		[
			/factory start on #7/,
			() => {
				expect(github.timeline.get(7)).toBeUndefined();
				// Right before the label arrives.
				github.beforeNext("POST", "/issues/7/labels", async () => {
					change("Third words");
				});
				return "yes";
			},
		],
		[
			/factory start on #7/,
			() => {
				expect(github.issues.get(7)?.labels).toEqual(labels);
				return "yes";
			},
		],
	);
	expect(text.match(/not the number of an open ticket/g)).toHaveLength(2);
	expect(text).toContain("by reporter. Read all of it");
	expect(text).toContain("Somebody changed the ticket just now");
	expect(text).toContain("so I took the label off again");
	expect(text).toContain("Third words");
	expect(github.issues.get(7)?.labels).toEqual([
		...labels,
		{ name: "ready-for-agent" },
	]);
});

it("notices a label that the factory would not count", async () => {
	world.github.writesVia = { id: 77, slug: "helper" };
	const { text } = await world.walk(
		...beforeLastStep,
		pick("Start a small ticket that I suggest"),
		create,
		openPage,
		[
			/come back here/,
			() => {
				world.github.label(made(), "ready-for-agent", "owner");
				return "";
			},
		],
	);
	expect(text).toContain("your sign-in belongs to an App");
	expect(text).toContain("I follow ticket");
});

it("does not lose sight of a ticket that started while GitHub was away", async () => {
	await world.walk(...everything);
	world.github.addIssue(7);
	world.github.loseAnswerTo("POST", "/issues/7/labels");
	const { text } = await world.walk(
		comeBack,
		pick("Start a ticket that is on GitHub"),
		[/Which ticket/, "7"],
		[/factory start on #7/, "yes"],
	);
	expect(text).toContain("I follow ticket #7");
	expect(text).not.toContain("Start with one small ticket");
});

it("does not take an old approval for the one it just gave", async () => {
	await world.walk(...everything);
	const { github } = world;
	github.addIssue(7, { body: "One\r\nTwo" });
	github.label(7, "ready-for-agent", "owner");
	github.label(
		...([7, "ready-for-agent"] as const),
		...([
			{ login: "acme-engineering[bot]", type: "Bot" },
			"unlabeled",
		] as const),
	);
	// The request never arrives, and GitHub gives no answer.
	github.breakNext("POST", "/issues/7/labels");
	const { text } = await world.walk(
		comeBack,
		pick("Start a ticket that is on GitHub"),
		[/Which ticket/, "7"],
		[/factory start on #7/, "yes"],
		openPage,
		[
			/come back here/,
			() => {
				github.label(7, "ready-for-agent", "owner");
				return "";
			},
		],
	);
	expect(text).toContain("does not show me yet that you added the label");
	expect(text).toContain("I follow ticket #7");
	expect(text).not.toContain("\r");
});

it("says what to do where GitHub takes no ticket", async () => {
	await world.walk(...everything);
	world.github.refuse("POST", "/issues", () => ({
		status: 410,
		headers: {},
		body: { message: "Issues has been disabled in this repository." },
	}));
	const { text, ending } = await world.walk(
		comeBack,
		pick("Start a small ticket that I suggest"),
		create,
	);
	expect(ending).toBe("finished");
	expect(text).toContain("Issues has been disabled");
	expect(text).toContain("Start with one small ticket");
});

it("says at level 2 that the person reviews, and offers no rule", async () => {
	world.meanwhile.push(
		testRun,
		() => {
			world.deliver(made());
			world.move(made(), "in-review");
		},
		() => world.complete(made()),
	);
	const { text, ending } = await world.walk(
		[/Do these choices fit/, "What it does"],
		[/What it does: /, "Level 2"],
		suggested,
		github,
		...engineering,
		...claude,
		files,
		test,
		pick("Start a small ticket that I suggest"),
		create,
	);
	expect(ending).toBe("finished");
	expect(text).toContain("Look at the change, and merge it here");
	expect(text).not.toContain("The factory checks the change");
	expect(text).not.toContain("offer you the merge rule");
	expect(text).toContain("Nothing is left to do");
	expect(world.github.rulesets).toEqual([]);
});

it("starts no ticket at level 1, and says where to change that", async () => {
	await world.walk(...everything);
	world.write(
		".factory/config.yml",
		world
			.read(".factory/config.yml")
			.replace("autonomyLevel: 3", "autonomyLevel: 1"),
	);
	world.git("commit", "-qam", "Only plan");
	world.git("push", "-q", "origin", "main");
	const { text } = await world.walk(comeBack);
	expect(text).toContain("works on no ticket");
	expect(text).toContain("choose level 2 or higher");
	expect(text).not.toContain("give a ticket the label");
});

const weekly = "  maxWeeklyAiCost: 15\n";
const monthly = "  maxMonthlyAiCost: 25\n";
it.each([
	[
		"all of them",
		weekly + monthly,
		"no more than $15 in a week and $25 in a month for all tickets together. Once agents cost $10 in 24 hours, all of them pause, until you close the issue that says so.",
	],
	[
		"only a week",
		weekly,
		"no more than $15 in a week for all tickets together. Once",
	],
	[
		"only a pause",
		"",
		"without a limit for a week or a month. Once agents cost $10",
	],
])("names every spending limit before a ticket starts: %s", async (_, limits, words) => {
	await world.walk(...everything);
	const path = ".factory/config.yml";
	const config = world.read(path);
	expect(config).toContain(monthly);
	world.write(
		path,
		config
			.replace(monthly, limits)
			.replace("breakers:\n", "breakers:\n  dailyAiCost: 10\n"),
	);
	world.git("commit", "-qam", "Other limits");
	world.git("push", "-q", "origin", "main");
	const { text } = await world.walk(
		comeBack,
		pick("Start a small ticket that I suggest"),
		[/create this ticket/, "no"],
		later,
	);
	expect(text).toContain(`up to $5 of AI for this ticket, and ${words}`);
});

it.each([
	["IMPLEMENTATION_ENABLED", "No agent starts to write code"],
	["REVIEW_ENABLED", "No agent starts a review"],
])("starts no first ticket that cannot finish while %s is off", async (name, off) => {
	await world.walk(...everything);
	world.github.variables.put(name, "false");
	const { text, ending } = await world.walk(comeBack);
	expect(ending).toBe("finished");
	expect(text).toContain(`${off} now, so a first ticket would not finish.`);
	expect(text).toContain(`Set the variable ${name} to true`);
	expect(text).toContain("acme/shop/settings/variables/actions");
});

it("still follows a ticket under way while a kind of work is off", async () => {
	await world.walk(...everything);
	world.github.addIssue(5, { labels: [{ name: "ready-to-merge" }] });
	world.deliver(5);
	world.github.variables.put("IMPLEMENTATION_ENABLED", "false");
	world.meanwhile.push(() => world.complete(5));
	const { text, ending } = await world.walk(comeBack, pick("Follow #"), [
		/turn the rule .* on now/,
		"no",
	]);
	expect(ending).toBe("finished");
	expect(text).toContain("so I start no other ticket");
	expect(text).not.toContain("Start a small ticket");
	expect(text).toContain("Ticket #5 is done");
});

it("offers the merge rule while coding is off, but not while reviews are", async () => {
	await world.walk(...everything);
	world.github.addIssue(5);
	world.complete(5);
	world.github.variables.put("REVIEW_ENABLED", "false");
	const held = await world.walk(comeBack);
	expect(held.ending).toBe("finished");
	expect(held.text).toContain(
		"No agent starts a review now, so the merge rule",
	);
	expect(held.text).toContain("Set the variable REVIEW_ENABLED to true");

	world.github.variables.put("REVIEW_ENABLED", "true");
	world.github.variables.put("IMPLEMENTATION_ENABLED", "false");
	world.github.variables.put("TICKET_CREATION_ENABLED", "false");
	await world.walk(comeBack, [/turn the rule .* on now/, "yes"]);
	expect(world.github.rulesets[0]?.enforcement).toBe("active");
});

it("goes on when GitHub does not show whether the factory is off", async () => {
	await world.walk(...everything);
	for (const path of ["", ...switches.map(({ name }) => `/${name}`)])
		world.github.refuse("GET", `/actions/variables${path}`, () => ({
			status: 403,
			headers: {},
			body: { message: "Resource not accessible" },
		}));
	const { text, ending } = await world.walk(comeBack, later);
	expect(ending).toBe("finished");
	expect(
		text.split("I can't see whether the factory is turned off"),
	).toHaveLength(2);
	expect(text).toContain("no ticket starts");
	expect(text).toContain("IMPLEMENTATION_ENABLED or REVIEW_ENABLED");
	expect(text).toContain("acme/shop/settings/variables/actions");
	expect(text).toContain("A first small ticket shows");
});

it("starts nothing while the factory is turned off", async () => {
	await world.walk(...everything);
	world.github.variables.put("FACTORY_ENABLED", "false");
	const { text, ending } = await world.walk(comeBack);
	expect(ending).toBe("finished");
	expect(text).toContain("The factory is turned off. No ticket starts");
	expect(text).toContain("Set the variable FACTORY_ENABLED to true");

	world.github.variables.put("FACTORY_ENABLED", "true");
	world.github.workflows.push({
		path: ".github/workflows/software-factory.yml",
		state: "disabled_inactivity",
	});
	const asleep = await world.walk(comeBack);
	expect(asleep.text).toContain("workflow of the factory is turned off");
});
