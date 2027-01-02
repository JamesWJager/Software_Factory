import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
	type Answer,
	again,
	claude,
	claudeKey,
	engineering,
	engineeringKey,
	everything,
	factoryRevision,
	files,
	GuideWorld,
	github,
	installed,
	isDone,
	keepSaved,
	later,
	openPage,
	ownApp,
	review,
	reviewKey,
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

it("sets a project up from nothing to a factory that signed in", async () => {
	const { ending, text } = await world.walk(...everything);
	expect(ending).toBe("finished");
	expect(text).toContain("Your software factory is set up");
	expect(text).toContain("12 labels that show where a ticket stands");
	expect(text).toContain("Label skip-factory-review: with it, an admin");
	expect(world.published).toEqual(expect.arrayContaining(installed));
	expect(world.git("status", "--porcelain")).toBe("");
	const config = world.read(".factory/config.yml");
	for (const line of [
		"autonomyLevel: 3",
		"maxCostPerTicket: 5",
		"maxMonthlyAiCost: 25",
		"appId: 11",
		"appId: 22",
		"providerSecret: CLAUDE_API_KEY",
		"- CI",
	])
		expect(config).toContain(line);
	expect(Object.fromEntries(world.saved)).toEqual({
		"factory-trusted/FACTORY_ENGINEERING_KEY": engineeringKey.privateKey,
		"factory-trusted/FACTORY_REVIEW_KEY": reviewKey.privateKey,
		"factory-agents/CLAUDE_API_KEY": claudeKey,
	});
	expect(world.github.rulesets).toMatchObject([
		{ name: "Software Factory", enforcement: "disabled" },
	]);
	// The forms on GitHub are filled in.
	const [form] = world.opened;
	expect(form).toMatch(/^https:\/\/github\.com\/settings\/apps\/new\?/);
	expect(Object.fromEntries(new URL(form ?? "").searchParams)).toMatchObject({
		name: "acme-engineering",
		public: "false",
		webhook_active: "false",
		contents: "write",
		checks: "read",
	});
	expect(existsSync(join(world.folder, "review.private-key.pem"))).toBe(false);
});

it("shows, passes on and keeps no key outside of GitHub", async () => {
	await world.walk(...everything);
	const traces = [
		...world.shown,
		...world.commands.flatMap(({ args }) => args),
		...world.opened,
		JSON.stringify(world.github.requests),
		...installed.map((path) => world.read(path)),
	].join("\n");
	for (const secret of [
		claudeKey,
		engineeringKey.privateKey.split("\n")[2],
		reviewKey.privateKey.split("\n")[2],
		"gho_ownertoken0123456789",
	])
		expect(traces).not.toContain(secret);
	expect(world.has(".git/software-factory-draft.yml")).toBe(false);
});

it("goes on where somebody stopped, without doing anything twice", async () => {
	const change: Answer[] = [
		[/Do these choices fit/, "What it does"],
		[/What it does: /, "Level 2"],
		[/Do these choices fit/, "Ticket limit"],
		[/Ticket limit\. /, "7"],
		[/Do these choices fit/, ""],
	];
	const first = await world.walk(...change, github, ...engineering);
	expect(first.ending).toBe("stopped");
	expect(world.published).not.toContain(workflow);
	const labels = world.github.labels.length;
	const writes = world.github.writes.length;

	const second = await world.walk(suggested, [/keep this App/, ""], ...claude, [
		/Should I do that/,
		"no",
	]);
	expect(second.text).toContain("These are your choices from last time");
	expect(second.text).toContain("$7 of AI for one ticket");
	expect(second.text).toContain("has every setting the factory needs");
	expect(second.text).toContain("Nothing was written to your project");
	expect(world.git("status", "--porcelain")).toBe("");
	expect(world.github.labels).toHaveLength(labels);
	expect(world.github.writes).toHaveLength(writes);

	await world.walk(
		suggested,
		[/keep this App/, ""],
		[/keep this key/, ""],
		files,
		test,
	);
	expect(world.read(".factory/config.yml")).toContain("maxCostPerTicket: 7");
	expect(world.published).toContain(workflow);
});

it("changes one choice, and says what it means and what fits", async () => {
	const { text, ending } = await world.walk(
		[/Do these choices fit/, "Monthly limit"],
		[/Monthly limit\. Most to spend on AI in a month, in dollars$/, "a lot"],
		[/Monthly limit/, "$50"],
		[/Do these choices fit/, "Left out"],
		[/Left out/, "raect"],
		[/Left out/, ""],
		[/Do these choices fit/, "Show costs"],
		[/Show costs: /, "Keep them in the factory's own"],
		[/Do these choices fit/, ""],
	);
	expect(ending).toBe("stopped");
	expect(text).toContain("When it is used up, tickets wait for the next month");
	expect(text).toContain("It is 25 now. Press only Enter to keep that.");
	expect(text).toContain(
		"! That does not fit here. Type an amount in dollars, such as 50, or none for no limit.",
	);
	expect(text).toContain("Unknown agent in disabledAgents: raect");
	expect(text).not.toContain("Invalid project configuration");
	expect(text).toContain("These are your choices now:");
	expect(text).toMatch(/Monthly limit +\$50 of AI in a month/);
	expect(text).toMatch(/Show costs +On each ticket and its pull request/);
	expect(text).toMatch(/Show costs +Only in the factory's own records/);
	expect(world.read(".git/software-factory-draft.yml")).toContain(
		"showCosts: false",
	);
	// Nothing else changed.
	expect(world.read(".git/software-factory-draft.yml")).toContain(
		"maxCostPerTicket: 5\n  maxMonthlyAiCost: 50",
	);
});

it("says what level 4 would need, as soon as somebody chooses it", async () => {
	const { text } = await world.walk(
		[/Do these choices fit/, "What it does"],
		[/What it does: /, "Level 4"],
		[/Automatic merges: /, ""],
		[/Do these choices fit/, ""],
	);
	const [before = "", after = ""] = text.split("These are your choices now:");
	expect(before).not.toContain("Automatic merging");
	expect(after).toContain("You still merge (level 4)");
	expect(after).toContain("The factory merges nothing yet");
	expect(after).toMatch(/Target branch: main$/m);
	expect(after).toMatch(/Switch: MERGE_ENABLED/);
	const draft = world.read(".git/software-factory-draft.yml");
	expect(draft).toContain("autonomyLevel: 4");
	expect(draft).not.toContain("mergeInto");
});

it("lets the factory merge only after a yes of its own, into the default branch", async () => {
	const { text } = await world.walk(
		[/Do these choices fit/, "What it does"],
		[/What it does: /, "Level 4"],
		[/Automatic merges: /, "The factory merges into main"],
		[/Do these choices fit/, "What it does"],
		// The one that holds now is marked.
		[/What it does: /, ""],
		[/Automatic merges: /, "I merge myself"],
		[/Do these choices fit/, ""],
	);
	expect(text).toContain("Level 4 alone merges nothing.");
	expect(text).toContain("Nobody asks you before each merge");
	const [, allowed = "", withdrawn = ""] = text.split(
		"These are your choices now:",
	);
	expect(allowed).toContain("merges them into main by itself (level 4)");
	expect(allowed).toContain("You let the factory merge into main by itself");
	expect(withdrawn).toContain("You still merge (level 4)");
	expect(world.read(".git/software-factory-draft.yml")).not.toContain(
		"mergeInto",
	);
});

it("offers a limit for each period, and lets the week start on any day", async () => {
	const { text } = await world.walk(
		[/Do these choices fit/, "Daily pause"],
		[/Daily pause\. Pause the agents .*24 hours/, "$10"],
		[/Do these choices fit/, "Weekly limit"],
		[/Weekly limit\. .*in a week/, "15"],
		[/Week start: /, "Wednesday"],
		[/Do these choices fit/, "Team"],
		[/Team\. /, ""],
		[/Do these choices fit/, ""],
	);
	expect(text).toMatch(/Daily pause +None\n/);
	expect(text).toMatch(/Weekly limit +No limit\n/);
	expect(text).toMatch(
		/Daily pause +At \$10 of AI in 24 hours, until you end it/,
	);
	expect(text).toMatch(
		/Weekly limit +\$15 of AI in a week, Wednesday to Tuesday/,
	);
	expect(text).toContain("Monday (as it is now)");
	expect(text).toContain("Settings > Usage");
	expect(text).toContain("are estimates");
	const draft = world.read(".git/software-factory-draft.yml");
	expect(draft).toContain("dailyAiCost: 10");
	expect(draft).toContain("maxWeeklyAiCost: 15\n  weekStartsOn: wednesday");
});

it("asks for no day without a weekly limit, and says which limit is missing", async () => {
	const ticket = "Without a ticket limit, one ticket could cost a lot.";
	const period =
		"Without a weekly or monthly limit, many tickets together could cost a lot.";
	const shown = () => world.shown.join("\n");
	const { text } = await world.walk(
		[/Do these choices fit/, "Weekly limit"],
		[/Weekly limit\. /, "20"],
		[/Week start: /, ""],
		[/Do these choices fit/, "Monthly limit"],
		[/Monthly limit\. /, "none"],
		[
			/Do these choices fit/,
			() => {
				expect(shown()).not.toContain("could cost a lot");
				return "Weekly limit";
			},
		],
		[/Weekly limit\. /, "none"],
		[
			/Do these choices fit/,
			() => {
				expect(shown()).toContain(period);
				expect(shown()).not.toContain(ticket);
				return "Ticket limit";
			},
		],
		[/Ticket limit\. /, "none"],
		[/Do these choices fit/, ""],
	);
	expect(text).toMatch(/Weekly limit +\$20 of AI in a week, Monday to Sunday/);
	expect(text).toContain(ticket);
});

it("keeps the weekly limit of somebody who stops at the day it starts", async () => {
	const { ending } = await world.walk(
		[/Do these choices fit/, "Weekly limit"],
		[/Weekly limit\. /, "20"],
	);
	expect(ending).toBe("stopped");
	expect(world.read(".git/software-factory-draft.yml")).toContain(
		"maxWeeklyAiCost: 20",
	);
});

it("finds a finished setup complete when it is walked again", async () => {
	await world.walk(...everything);
	const commit = world.git("rev-parse", "origin/main");
	const { ending, text } = await world.walk(
		again,
		suggested,
		...keepSaved,
		[/Should I start it/, "no"],
		later,
	);
	expect(ending).toBe("finished");
	expect(text).not.toContain("Created");
	expect(text).toContain("The test did not run");
	expect(world.git("rev-parse", "origin/main")).toBe(commit);
});

it("creates nothing without a yes, and can show every detail first", async () => {
	const { ending, text } = await world.walk(
		suggested,
		[/create this on GitHub/, ""],
		[/create this on GitHub/, "show"],
		[/create this on GitHub/, "no"],
	);
	expect(ending).toBe("stopped");
	expect(text).toContain("Nothing was changed on GitHub");
	expect(text).toMatch(/Plan [a-f0-9]{64}/);
	expect(world.github.writes).toEqual([]);
});

it("notices swapped, foreign and incomplete Apps before it saves a key", async () => {
	world.addApp(11, "engineering", { selection: undefined });
	const key = () => world.saveKey("right", engineeringKey);
	const { text } = await world.walk(
		suggested,
		github,
		[/Which App/, "Use another App"],
		[/App ID/, "Iv23abc"],
		[/App ID/, ""],
		...ownApp("engineering", 11),
		[/key file of/, ""],
		openPage,
		isDone,
		[/key file of/, join(world.folder, "none.pem")],
		[/key file of/, join(world.project, "package.json")],
		[/key file of/, "-----BEGIN RSA PRIVATE KEY-----"],
		[/key file of/, () => world.saveKey("wrong", reviewKey)],
		[/key file of/, key],
		// Not installed yet, then with the permissions of the other App.
		openPage,
		[
			/come back here/,
			() => {
				world.addApp(11, "engineering", {
					permissions: { ...world.apps.get(22)?.permissions },
				});
				return "";
			},
		],
		openPage,
		[
			/come back here/,
			() => {
				world.addApp(11, "engineering", { selection: "all" });
				return "";
			},
		],
		[/limit it/, "yes"],
		openPage,
		[
			/come back here/,
			() => {
				expect(world.saved.size).toBe(0);
				world.addApp(11, "engineering");
				return "";
			},
		],
		[/delete/, "no"],
		...ownApp("review", 11),
	);
	for (const said of [
		"That is the Client ID",
		"There is no file at",
		"holds no key of an App",
		"That is the key itself",
		"GitHub does not accept this key for your engineering App, App 11",
		"not installed on acme/shop yet",
		"Contents: Read and write, Issues: Read and write",
		"It looks like your review App",
		"installed on all your repositories",
		"App 11 is already your engineering App",
	])
		expect(text).toContain(said);
	expect(world.saved.size).toBe(1);
	expect(existsSync(join(world.folder, "right.private-key.pem"))).toBe(true);
});

it("offers the Apps that another project of the same owner uses", async () => {
	world.addApp(4711, "engineering");
	world.addApp(4712, "review");
	world.addNeighbor(
		"blog",
		{ engineering: 4711, review: 4712 },
		{
			checkSuites: [{ id: 4712, slug: "acme-review" }],
			comments: [null, { id: 4711, slug: "acme-engineering" }],
		},
	);
	const { text } = await world.walk(
		suggested,
		github,
		[/Which App/, "acme-"],
		[/key file of/, () => world.saveKey("engineering", engineeringKey)],
		[/delete/, "no"],
		[/Which App/, "acme-"],
		[/key file of/, () => world.saveKey("review", reviewKey)],
		[/delete/, "no"],
	);
	const [engineeringPart, reviewPart = ""] = text.split(/Step 4 of \d/);
	expect(engineeringPart).toContain("acme-engineering, App 4711, used by blog");
	expect(engineeringPart).not.toContain("4712");
	expect(reviewPart).toContain("acme-review, App 4712, used by blog");
	expect(reviewPart).not.toContain("App 4711");
	const draft = world.read(".git/software-factory-draft.yml");
	expect(draft).toContain("appId: 4711");
	expect(draft).toContain("appId: 4712");
	expect(world.opened).toEqual([]);
});

/** The lines that offer an App, in this part of the walk. */
const offers = (text = "") =>
	[...text.matchAll(/^.*App \d+, used by .*$/gm)].map(([line]) => line);

it("offers an App only for the part it has in every project", async () => {
	world.addNeighbor("blog", { engineering: 4711, review: 4712 });
	world.addNeighbor("wiki", { engineering: 4711, review: 4714 });
	world.addNeighbor("mixed", { engineering: 4714, review: 4715 });
	world.addNeighbor("copy", { engineering: 4717 }, { isFork: true });
	world.addApp(4711, "engineering");
	const { text } = await world.walk(
		suggested,
		github,
		[/Which App/, "App 4711"],
		[/key file of/, () => world.saveKey("engineering", engineeringKey)],
		[/delete/, "no"],
	);
	const [engineeringPart, reviewPart] = text.split(/Step 4 of \d/);
	expect(offers(engineeringPart)).toEqual(["App 4711, used by blog and wiki"]);
	expect(offers(reviewPart)).toEqual([
		"App 4712, used by blog",
		"App 4715, used by mixed",
	]);
});

it("never offers the App that this project already uses for the other part", async () => {
	world.addNeighbor("blog", { review: 4712 });
	world.addApp(4712, "engineering");
	const { text } = await world.walk(
		suggested,
		github,
		...ownApp("engineering", 4712),
		[/key file of/, () => world.saveKey("engineering", engineeringKey)],
		[/delete/, "no"],
		...ownApp("review", 4712),
	);
	expect(offers(text)).toEqual([]);
	expect(text).toContain("App 4712 is already your engineering App");
});

it("reads the Apps of a project whatever else its configuration says", async () => {
	const config = (text: string) => ({ config: text });
	world.addNeighbor(
		"later",
		{},
		config(
			"newSetting: 1\nidentities: {deployment: {appId: 1}, review: none, engineering: {appId: 4716, more: 1}}\n",
		),
	);
	world.addNeighbor("broken", {}, config("identities: ["));
	world.addNeighbor("odd", {}, config("identities: {engineering: 7}"));
	world.addNeighbor("empty", {}, config(""));
	world.addNeighbor(
		"huge",
		{},
		config(`identities: {engineering: {appId: 4719}}\n${"#".repeat(70_000)}`),
	);
	const { text } = await world.walk(suggested, github);
	expect(offers(text)).toEqual(["App 4716, used by later"]);
});

it("finds an App's name in any project that shows it", async () => {
	const ids = { engineering: 4711 };
	world.addNeighbor("fresh", ids);
	world.addNeighbor("silent", ids, { isSilent: true });
	world.addNeighbor("blog", ids, {
		comments: [{ id: 4711, slug: "acme-engineering" }],
	});
	const { text } = await world.walk(suggested, github);
	expect(offers(text)).toEqual([
		"acme-engineering, App 4711, used by fresh, silent and 1 more",
	]);
});

it("looks through many repositories and does not fill the screen", async () => {
	for (let number = 1; number <= 150; number++)
		world.neighbors.set(`other-${number}`, {});
	for (let number = 1; number <= 12; number++)
		world.addNeighbor(`shop-${number}`, { engineering: 5000 + number });
	const { text } = await world.walk(suggested, github);
	expect(offers(text)).toHaveLength(9);
	expect(text).toContain("There are 3 more");
});

it("says when it did not look at every repository", async () => {
	for (let number = 1; number <= 500; number++)
		world.neighbors.set(`other-${number}`, {});
	world.addNeighbor("old", { engineering: 4711 });
	const { text } = await world.walk(suggested, github);
	expect(text).toContain("none in the 500 repositories that changed last");
});

it("leads somebody on who picked an App that is gone", async () => {
	world.addNeighbor("blog", { engineering: 4711 });
	const { text } = await world.walk(
		suggested,
		github,
		[/Which App/, "App 4711"],
		[/key file of/, () => world.saveKey("old", engineeringKey)],
		// Not offered again, neither from the list nor as the one chosen before.
		...engineering,
	);
	expect(offers(text)).toHaveLength(1);
	expect(text).not.toContain("Go on with App 4711");
	expect(text).toContain("! GitHub knows no App 4711");
	expect(text).toContain("Signed in as acme-engineering");
	expect(world.read(".git/software-factory-draft.yml")).toContain("appId: 11");
	expect(world.opened).toHaveLength(1);
});

it("lets somebody who comes back change the App they had chosen", async () => {
	world.addNeighbor("blog", { engineering: 4711 });
	await world.walk(suggested, github, [/Which App/, "App 4711"]);
	const { text } = await world.walk(
		suggested,
		[/Which App/, "Make a new one"],
		...engineering.slice(1),
	);
	expect(text).toContain("I found none there");
	expect(text).toContain("Signed in as acme-engineering");
	expect(world.read(".git/software-factory-draft.yml")).toContain("appId: 11");
});

it("tries again when GitHub fails once", async () => {
	world.addNeighbor("blog", { engineering: 4711 });
	let failures = 1;
	world.searchAnswer = () =>
		failures-- > 0 ? { status: 502, headers: {}, body: undefined } : undefined;
	const { text } = await world.walk(suggested, github);
	expect(offers(text)).toHaveLength(1);
});

it("goes on without the list when GitHub does not answer", async () => {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	try {
		world.searchAnswer = async () => {
			await vi.advanceTimersByTimeAsync(20_000);
			return new Promise(() => {});
		};
		const { text } = await world.walk(suggested, github, [
			/Which App/,
			"Make a new one",
		]);
		expect(text).toContain("GitHub took too long");
	} finally {
		vi.useRealTimers();
	}
});

it.each([
	[
		"finds no App",
		() => world.addNeighbor("blog", {}, { config: "version: 1" }),
		"I found none there",
	],
	[
		"may not look",
		() => {
			world.searchAnswer = () => ({
				status: 403,
				headers: {},
				body: { message: "Resource protected by organization SAML" },
			});
		},
		"! That did not work, but you can go on",
	],
	[
		"is refused inside an answer",
		() => {
			world.searchAnswer = () => ({
				status: 200,
				headers: {},
				body: { data: null, errors: [{ message: "Something went wrong" }] },
			});
		},
		"Something went wrong",
	],
	[
		"gets an answer it does not know",
		() => {
			world.searchAnswer = () => ({
				status: 200,
				headers: {},
				body: { data: { repositoryOwner: null } },
			});
		},
		"! That did not work, but you can go on",
	],
])("asks as before when it %s", async (_name, arrange, said) => {
	arrange();
	const { ending, text } = await world.walk(...everything);
	expect(ending).toBe("finished");
	expect(text).toContain(said);
	expect(text).toContain("Use another App that I have");
	expect(offers(text)).toEqual([]);
});

it("notices an App from before the switches, which cannot read them", async () => {
	const { actions_variables: _, ...before } =
		world.apps.get(11)?.permissions ?? {};
	world.addApp(11, "engineering", { permissions: before });
	const { text } = await world.walk(
		suggested,
		github,
		...ownApp("engineering", 11),
		[/key file of/, () => world.saveKey("engineering", engineeringKey)],
		openPage,
		[
			/come back here/,
			() => {
				world.addApp(11, "engineering");
				return "";
			},
		],
		[/delete/, "no"],
	);
	expect(text).toContain(
		"still needs these permissions: Variables: Read-only.",
	);
	expect(text).toContain("may do all it needs to");

	// A saved key tells nothing, so the person gets the list to compare.
	const second = await world.walk(suggested, [/keep this App/, ""]);
	expect(second.text).toMatch(/It needs: .*Variables: Read-only/);
});

it("does not call a test passed while the factory is turned off", async () => {
	world.github.variables.put("FACTORY_ENABLED", "false");
	const { ending, text } = await world.walk(
		...everything.slice(0, everything.indexOf(test)),
	);
	expect(ending).toBe("finished");
	expect(text).toContain("The factory is turned off, so I can't test it");
	expect(text).toContain("acme/shop/settings/variables/actions");
	expect(text).not.toContain("The factory started on GitHub");
	expect(world.runs).toEqual([]);
});

it("says for which agents each App is wherever it asks for one", async () => {
	const { text } = await world.walk(...everything);
	for (const [name, agents] of [
		["engineering", "agents that write code"],
		["review", "agents that review code"],
	]) {
		expect(text).toContain(`The ${name} App, for the ${agents}`);
		expect(text).toContain(`What is the App ID of the ${name} App?`);
		expect(text).toContain(`Where is the key file of the ${name} App?`);
		expect(text).toContain(`your ${name} App. It is installed on`);
	}
	const second = await world.walk(again, suggested, [/keep this App/, ""]);
	expect(second.text).toContain("Your engineering App is App 11");
	expect(second.text).toContain("Your review App is App 22");
});

it("takes a key file wherever somebody drags it in", async () => {
	const engineeringFile = () =>
		`'${world.saveKey("engineering", engineeringKey)}' `;
	const first = await world.walk(
		suggested,
		github,
		// Before the App ID, which it still needs.
		[/Which App/, "Use another App"],
		[/App ID/, engineeringFile],
		[/App ID/, "11"],
		[/delete/, "no"],
		...ownApp("review", 22),
		[/key file of/, engineeringFile],
		[/key file of/, ""],
		isDone,
		[/key file of/, join(world.folder, "none.pem")],
		[/key file of/, () => world.saveKey("review", reviewKey)],
		[/delete/, "no"],
	);
	expect(first.text).toContain("I have the key file engineering.private-key");
	expect(first.text).toContain("There is no file at");
	expect(first.text).toContain("for your review App, App 22");
	expect(world.opened).toEqual([]);

	// Another one, while the App is not installed yet.
	world.addApp(11, "engineering", { selection: undefined });
	const second = await world.walk(
		suggested,
		github,
		[/keep this App/, "Replace"],
		[/Which App/, "Go on with App 11"],
		[/key file of/, engineeringFile],
		[
			/come back here/,
			() => {
				world.addApp(11, "engineering");
				return "Use another key file";
			},
		],
		[/key file of/, () => world.saveKey("again", engineeringKey)],
		[/delete .*again/, "no"],
	);
	expect(second.text).toContain("Signed in as acme-engineering");
	expect(world.opened).toEqual([]);
});

it("takes a Claude key before its page opens, and none where it shows", async () => {
	const { text } = await world.walk(
		suggested,
		github,
		[/Which App/, "Use another App"],
		// It shows here.
		[/App ID/, claudeKey],
		[/App ID/, ""],
		...engineering,
		...review,
		[/How do you/, "With an API key"],
		isDone,
		[/Nothing appears/, claudeKey],
		[/Should I do that/, "no"],
	);
	expect(text).toContain("I did not use or save it");
	expect(text).toContain("Anthropic accepts this key");
	expect(text).not.toContain(claudeKey);
	expect(world.opened.join()).not.toContain("claude.com");
	expect(world.saved.get("factory-agents/CLAUDE_API_KEY")).toBe(claudeKey);
});

it("takes only a complete Claude key that Anthropic accepts", async () => {
	world.credential = "refused";
	const { text } = await world.walk(
		suggested,
		github,
		...engineering,
		...review,
		[/How do you/, "With an API key"],
		isDone,
		[/Paste it here/, ""],
		[/Paste it here/, "sk-ant-api03-short"],
		[/Paste it here/, claudeKey],
		[
			/Paste it here/,
			() => {
				expect(world.saved.size).toBe(2);
				world.credential = "unknown";
				return claudeKey;
			},
		],
		[/Should I do that/, "no"],
	);
	expect(text).toContain("Anthropic does not accept this key");
	expect(text).toContain("could not try the key");
	expect(text).toContain("Nothing arrived");
	expect(text).toContain("It has 18 characters");
	expect(text).not.toContain("api03-short");
});

it("offers colors to a project whose labels are all the same", async () => {
	await world.walk(...everything);
	const { labels } = world.github;
	const colored = structuredClone(labels);
	for (const label of labels) label.color = "c5def5";

	const declined = await world.walk(again, suggested, [/color them/, "no"]);
	expect(declined.text).toContain("Nothing was changed on GitHub");
	expect(labels[0]?.color).toBe("c5def5");

	const { text } = await world.walk(
		again,
		suggested,
		[/color them/, "show"],
		[/color them/, "yes"],
	);
	expect(text).toContain("which tickets wait for you");
	expect(text).toContain("needs-triage, needs-info");
	expect(text).toContain("from #c5def5, which nobody chose, to #fbca04");
	expect(text).toContain("Nothing else that exists is changed");
	expect(labels).toEqual(colored);
});

it("warns before the factory could go on with old tickets", async () => {
	world.github.addIssue(19, { labels: [{ name: "ready-for-agent" }] });
	world.github.addIssue(20, { labels: [{ name: "bug" }] });
	const { ending, text } = await world.walk(
		suggested,
		github,
		...engineering,
		...review,
		...claude,
		[/May the factory work on them/, "no"],
		[
			/come back here/,
			() => {
				expect(world.published).not.toContain(workflow);
				world.github.issues.delete(19);
				return "I have closed them";
			},
		],
		files,
		rule,
		test,
		// Ticket 20 is a way to start as well.
		later,
	);
	expect(ending).toBe("finished");
	expect(text).toContain("Start a ticket that is on GitHub already");
	expect(text).toContain("approved or already under way: #19.");
	expect(text).toContain("it costs nothing but");
	expect(text).toContain("stays off for now");
});

it("tells tickets that cost money from those nobody approved", async () => {
	const { github: project } = world;
	const triage = { labels: [{ name: "needs-triage" }] };
	const claude = { id: 1236702, slug: "claude" };
	const factory = { login: "acme-engineering[bot]", type: "Bot" };
	for (const number of [19, 20, 21, 22, 23]) project.addIssue(number, triage);
	project.label(19, "ready-for-agent", "owner", "labeled", claude);
	project.label(20, "ready-for-agent", "visitor");
	project.label(21, "ready-for-agent", "owner");
	project.label(22, "ready-for-agent", "owner");
	project.label(22, "ready-for-agent", "owner", "unlabeled");
	// The factory takes the label off when it starts to look at a ticket.
	for (const number of [19, 20, 21])
		project.label(number, "ready-for-agent", factory, "unlabeled");
	const { text } = await world.walk(
		...everything.slice(0, everything.indexOf(files)),
		[
			/May the factory work on them/,
			() => {
				project.close(21, "owner");
				return "no";
			},
		],
		isDone,
		files,
		rule,
		[/Should I start it/, "no"],
	);
	expect(text).toContain("approved or already under way: #21.");
	expect(text).toContain("leaves them alone: #19, #20, #22, #23.");
	expect(text).toContain("work on #19, #20, #22, #23 yet, so no agent");
	expect(text).toContain("runs no AI");
});

it("says which tickets the test goes on with", async () => {
	world.github.addIssue(19, { labels: [{ name: "needs-rework" }] });
	const { text } = await world.walk(
		...everything.slice(0, everything.indexOf(files)),
		[/May the factory work on them/, "yes"],
		files,
		rule,
		[/Should I start it/, "no"],
	);
	expect(text).toContain(
		"goes on with these tickets, and that costs money: #19.",
	);
	expect(text).not.toContain("runs no AI");
});

/** What the GitHub CLI shows of a run that failed with these words. */
const failed = (...words: string[]) =>
	[
		"##[group]Run node main.js decide",
		"  FACTORY_ENGINEERING_KEY: ***",
		"##[endgroup]",
		...words,
		"##[error]Process completed with exit code 1.",
	]
		.map(
			(line) => `decide\tDecide what to do\t2027-01-01T23:48:07.12Z ${line}\n`,
		)
		.join("");
const lacksVariables =
	"Cannot read the switch FACTORY_ENABLED. The engineering App needs these repository permissions: Variables: Read-only. Add what is missing on the page of the App, and accept it where the App is installed on acme/shop.";
const untilTest = everything.slice(0, everything.indexOf(later));

it("names why the test failed and what already works, and tries again", async () => {
	world.runConclusion = "failure";
	world.failureLog = failed(lacksVariables);
	const { ending, text } = await world.walk(
		...untilTest,
		openPage,
		[
			/come back here/,
			() => {
				world.runConclusion = "success";
				return "I have done it. Try the test again";
			},
		],
		test,
		later,
	);
	expect(ending).toBe("finished");
	expect(text).toContain(
		"I know why. Your engineering App is not allowed to do its part yet. It needs: Variables: Read-only.",
	);
	expect(text).toContain("Everything up to step 6 is done and stays");
	expect(text).toMatch(/beside App 11[\s\S]*Where the App is installed/);
	expect(world.opened.at(-1)).toBe("https://github.com/settings/apps");
	expect(world.runs).toHaveLength(2);
	expect(text).toContain("Your software factory is set up");
});

it.each([
	[
		"The review App is not installed on acme/shop",
		"Your review App is not installed on acme/shop.",
	],
	[
		"The engineering App is suspended on acme/shop",
		"Your engineering App is suspended on acme/shop.",
	],
	["Secret X is not a private key", "The factory says: Secret X is not a"],
	["Odd\u001b[2J words", "The factory says: Odd"],
])("says what the factory said when it stops with: %s", async (said, shown) => {
	world.runConclusion = "failure";
	world.failureLog = failed(said);
	const { ending, text } = await world.walk(...untilTest, [
		/come back here/,
		"Do it later",
	]);
	// A ticket could not work either, so it offers none.
	expect(ending).toBe("finished");
	expect(text).toContain(shown);
	expect(text).toContain("only the test is left");
	expect(text).toContain("✓ Steps 1 to 6 are finished");
	expect(text).not.toContain("Your software factory is set up");
	expect(text).toContain("After the test passes, I help you");
});

it("shows the page of a failed test when GitHub does not say why", async () => {
	world.runConclusion = "failure";
	const { text } = await world.walk(...untilTest, openPage);
	expect(text).toContain("GitHub does not show me why");
	expect(world.opened.at(-1)).toBe(
		"https://github.com/acme/shop/actions/runs/1",
	);
});

/** Puts an earlier version of the factory into the project. */
function installEarlier() {
	const earlier = "ab".repeat(20);
	world.write(
		workflow,
		world.read(workflow).replaceAll(factoryRevision, earlier),
	);
	world.commit("An earlier version", workflow);
	world.git("push", "-q", "origin", "main");
	world.factoryCommits = [earlier, factoryRevision];
}
const auth = "adapters/github/src/auth.ts";
const withoutVariables = () =>
	readFileSync(auth, "utf8").replace('actions_variables: "read"', "");

it("asks for a new permission before it changes a file", async () => {
	await world.walk(...everything);
	installEarlier();
	world.earlierFiles.set(auth, withoutVariables());
	const before = world.git("rev-parse", "origin/main");
	const { text } = await world.walk(
		again,
		suggested,
		[
			/come back here/,
			() => {
				expect(world.git("rev-parse", "origin/main")).toBe(before);
				expect(world.git("status", "--porcelain")).toBe("");
				return "open";
			},
		],
		[
			// Nobody says by a slip what the guide can't see.
			/come back here/,
			"",
		],
		[/come back here/, "I have done it in both"],
	);
	expect(text).toContain(
		"App 11 needs this, and may not have it yet: Variables: Read-only. The version of the factory that you are about to install needs more",
	);
	// The review App needs nothing new.
	expect(text).toContain("Do you want to keep this App?");
	expect(text).not.toContain("App 22 needs");
});

it("looks at the permissions itself when it gets the key file", async () => {
	await world.walk(...everything);
	installEarlier();
	world.earlierFiles.set(auth, withoutVariables());
	const { actions_variables: _, ...permissions } =
		world.apps.get(11)?.permissions ?? {};
	world.addApp(11, "engineering", { permissions });
	const { text } = await world.walk(
		again,
		suggested,
		[/come back here/, "Check it now"],
		[/key file of/, () => world.saveKey("engineering", engineeringKey)],
		[
			/come back here/,
			() => {
				world.addApp(11, "engineering");
				return "I have done it";
			},
		],
		[/delete/, "no"],
		[/keep this App/, ""],
	);
	expect(text).toContain("still needs these permissions: Variables: Read-only");
	expect(text).toContain("may do all it needs to");
});

it("names every permission that may be missing, and lets somebody take another App", async () => {
	await world.walk(...everything);
	installEarlier();
	world.earlierFiles.set(auth, withoutVariables());
	world.failureLog = failed(
		lacksVariables.replace("Variables: Read-only", "Issues: Read and write"),
	);
	world.runs.unshift({ id: 9, status: "completed", conclusion: "failure" });
	const { text } = await world.walk(
		again,
		suggested,
		[/come back here/, "Replace the App or its key"],
		[/Which App should be your engineering App/, "Make a new one"],
	);
	expect(text).toMatch(
		/may not have it yet: (?=[^.]*Variables: Read-only)[^.]*Issues: Read and write/,
	);
	expect(text).toContain("about to install needs more");
	expect(text).toContain("The factory's last run on GitHub stopped");
});

it("does not count the test as done when it did not run", async () => {
	const { ending, text } = await world.walk(
		...everything.slice(0, everything.indexOf(test)),
		[/Should I start it/, "no"],
	);
	expect(ending).toBe("stopped");
	expect(text).toContain("Steps 1 to 6 are done");
	expect(text).toContain("The test in step 7 did not run.");
});

it("remembers what the last run lacked when somebody comes back", async () => {
	world.runConclusion = "failure";
	world.failureLog = failed(lacksVariables);
	await world.walk(...untilTest, [/come back here/, "Do it later"]);
	const { text } = await world.walk(again, suggested);
	expect(text).toContain("The factory's last run on GitHub stopped because");
	expect(text).toContain("The guide ended in step 3");
	expect(text).toContain("Steps 1 and 2 are done");
});

it("has the rule follow another review App", async () => {
	await world.walk(...everything);
	world.addApp(33, "review");
	const { text } = await world.walk(
		again,
		suggested,
		[/keep this App/, ""],
		[/keep this App/, "replace"],
		...ownApp("review", 33),
		[/key file of/, () => world.saveKey("review", reviewKey)],
		[/delete/, "yes"],
		[/keep this key/, ""],
		files,
		openPage,
		[
			/come back here/,
			() => {
				world.github.rulesets.splice(0);
				return "";
			},
		],
		rule,
		test,
	);
	expect(text).toContain("does not fit your choices");
	expect(JSON.stringify(world.github.rulesets)).toContain(
		'"integration_id":33',
	);
});

it("leaves a configuration to the person who wrote it", async () => {
	world.write(".factory/config.yml", "autonomyLevel: 3 # mine\n");
	world.git("add", "-A");
	world.git("commit", "-qm", "Mine");
	world.git("push", "-q", "origin", "main");
	const { text } = await world.walk(
		[/Do these choices fit/, ""],
		github,
		...ownApp("engineering", 11),
		[
			/come back here/,
			() => {
				world.write(
					".factory/config.yml",
					"autonomyLevel: 3 # mine\nidentities: {engineering: {appId: 11}}\n",
				);
				return "";
			},
		],
		[/key file of/, () => world.saveKey("engineering", engineeringKey)],
		[/delete/, "no"],
	);
	expect(text).toContain("docs/configuration.md#limit-spending");
	expect(text).toContain("appId: 11");
	expect(world.read(".factory/config.yml")).toContain("# mine");
});

it.each([
	[
		"no GitHub CLI",
		() => void Object.assign(world, { hasGh: false }),
		"cli.github.com",
	],
	[
		"no sign-in",
		() => void Object.assign(world, { isSignedIn: false }),
		"gh auth login",
	],
	[
		"no rights",
		() => {
			world.repository.admin = false;
		},
		"cannot change the settings of acme/shop",
	],
	[
		"no repository",
		() => world.git("remote", "remove", "origin"),
		"no connection to a repository",
	],
	[
		"a push that goes elsewhere",
		() =>
			world.git(
				...["config", "remote.origin.pushurl"],
				"https://github.com/fork/shop.git",
			),
		"pushes it somewhere else",
	],
	[
		"an address of another form",
		() =>
			world.git("remote", "set-url", "origin", "git@github-work:acme/shop.git"),
		"git remote set-url origin",
	],
	[
		"an outdated factory",
		() => {
			world.comparison = { status: "behind", behind_by: 3 };
		},
		"3 changes behind",
	],
])("explains what to do with %s", async (_name, arrange, said) => {
	arrange();
	const { ending, text } = await world.walk();
	expect(ending).toBe("stopped");
	expect(text).toContain(said);
	expect(world.github.writes).toEqual([]);
});

it("reads the sign-in again after somebody changed it", async () => {
	world.isSignedIn = false;
	const { text } = await world.walk([
		/come back here/,
		() => {
			world.isSignedIn = true;
			return "";
		},
	]);
	expect(text).toContain("you can change its settings");
});

it.each([
	[
		"changed",
		() => {
			world.factoryChanges = " M package.json";
		},
	],
	[
		"unpublished",
		() => {
			world.comparison = undefined;
		},
	],
])("refuses a factory that is %s, because no project could run it", async (_name, arrange) => {
	arrange();
	await expect(world.walk()).rejects.toThrow(
		/your project could|can only run/i,
	);
});

it("takes a project to a newer factory, and never back to an older one", async () => {
	await world.walk(...everything);
	const other = "ab".repeat(20);
	world.write(
		workflow,
		world.read(workflow).replaceAll(factoryRevision, other),
	);
	world.commit("Another version", workflow);
	world.git("push", "-q", "origin", "main");
	const before = world.git("rev-parse", "origin/main");
	world.github.requests.length = 0;
	world.factoryCommits = [factoryRevision, other];
	await expect(world.walk(again)).rejects.toThrow(
		/already uses a newer version.*Going back is not supported/,
	);
	expect(world.github.writes).toEqual([]);
	expect(world.git("rev-parse", "origin/main")).toBe(before);

	world.factoryCommits = [other, factoryRevision];
	const { ending } = await world.walk(
		...[again, suggested, ...keepSaved, files, test, later],
	);
	expect(ending).toBe("finished");
	expect(world.git("show", `origin/main:${workflow}`)).toContain(
		factoryRevision,
	);
});

it("explains how to put the factory on its own repository", async () => {
	world.given = process.cwd();
	await expect(world.walk()).rejects.toThrow("Nothing was changed");
	const text = world.shown.join("\n");
	expect(text).toContain("This is the folder the factory itself runs from");
	expect(text).toContain("make a second copy of it");
	expect(text).toContain("You need no second repository on GitHub");
	expect(text).toContain(
		"git clone https://github.com/JamesWJager/Software_Factory.git ../software-factory-project\npnpm guide ../software-factory-project",
	);
	expect(world.github.writes).toEqual([]);
});

it("stops where GitHub offers no environments for the keys", async () => {
	const refusal = () => ({
		status: 404,
		headers: {},
		body: { message: "Not Found" },
	});
	for (const name of ["factory-trusted", "factory-agents"])
		world.github.refuse("PUT", `/environments/${name}`, refusal);
	const { ending, text } = await world.walk(suggested, github);
	expect(ending).toBe("stopped");
	expect(text).toContain("environments need a paid plan");
	expect(world.saved.size).toBe(0);
});

it("puts the missing switches on the page where their owner finds them", async () => {
	world.github.variables.put("REVIEW_ENABLED", "false");
	const { text } = await world.walk(suggested, github);
	expect(text).toContain(
		"Switch FACTORY_ENABLED: Set it to false to stop everything the factory does on GitHub. It starts as true",
	);
	expect(text).not.toContain("Switch REVIEW_ENABLED");
	const values = [...world.github.variables.values()];
	expect(
		Object.fromEntries(values.map(({ name, value }) => [name, value])),
	).toEqual({
		FACTORY_ENABLED: "true",
		IMPLEMENTATION_ENABLED: "true",
		REVIEW_ENABLED: "false",
		MERGE_ENABLED: "true",
		TICKET_CREATION_ENABLED: "true",
	});
});

it.each([
	"GET",
	"POST",
])("goes on without the switches when GitHub refuses a %s", async (method) => {
	world.github.refuse(method, "/actions/variables", () => ({
		status: 403,
		headers: {},
		body: { message: "Resource not accessible" },
	}));
	const { ending, text } = await world.walk(...everything);
	expect(text).toContain("write access to Variables");
	expect(text).toContain("The factory also works without them");
	expect(text).toContain("acme/shop/settings/variables/actions");
	// A factory that is turned off passes the test as well.
	if (method === "GET")
		expect(text).toContain("I can't see whether the factory is turned off");
	expect(text).not.toContain("environments need a paid plan");
	expect(ending).toBe("finished");
});
