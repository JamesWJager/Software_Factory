import { existsSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
	type Answer,
	claude,
	claudeKey,
	engineering,
	engineeringKey,
	everything,
	files,
	GuideWorld,
	github,
	installed,
	keepSaved,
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
		[/use these choices/, "1"],
		[/What it does\. .*\[3\]/, "2"],
		[/use these choices/, "2"],
		[/Ticket limit\. .*\[5\]/, "7"],
		[/use these choices/, ""],
	];
	const first = await world.walk(...change, github, ...engineering);
	expect(first.ending).toBe("stopped");
	expect(world.published).not.toContain(workflow);
	const labels = world.github.labels.length;
	const writes = world.github.writes.length;

	const second = await world.walk(suggested, [/keep both/, ""], ...claude, [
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

	await world.walk(suggested, [/keep both/, ""], [/keep it/, ""], files, test);
	expect(world.read(".factory/config.yml")).toContain("maxCostPerTicket: 7");
	expect(world.published).toContain(workflow);
});

it("changes one choice, and explains itself to somebody who answers in words", async () => {
	const { text, ending } = await world.walk(
		[/use these choices/, "Lets raise the cap to $50 a month"],
		[/use these choices/, "change"],
		[/use these choices/, "50"],
		[/use these choices/, "3"],
		[/Monthly limit\. Most to spend on AI in a month.*\[25\]/, "a lot"],
		[/Monthly limit/, "$50"],
		[/use these choices/, "5"],
		[/Left out/, "raect"],
		[/Left out/, ""],
		[/use these choices/, ""],
	);
	expect(ending).toBe("stopped");
	expect(text.match(/only a number from 1 to 9/g)).toHaveLength(3);
	expect(text).toContain("To change the monthly limit, for example, type 3.");
	expect(text).toContain(
		"! That does not fit here. Type an amount in dollars, such as 50, or none.",
	);
	expect(text).toContain("Unknown agent in disabledAgents: raect");
	expect(text).not.toContain("Invalid project configuration");
	expect(text).toContain("These are your choices now:");
	expect(text).toMatch(/3\. Monthly limit +\$50 of AI in a month/);
	// Only that one changed.
	expect(world.read(".git/software-factory-draft.yml")).toContain(
		"maxCostPerTicket: 5\n  maxMonthlyAiCost: 50",
	);
});

it("does not take a sentence for a no where a word replaces a key", async () => {
	await world.walk(suggested, github, ...engineering);
	const { text } = await world.walk(
		suggested,
		[/keep both/, "I want to replace it"],
		[/keep both/, "replace"],
	);
	expect(text).toContain("! Please type only the word replace, or nothing");
});

it("finds a finished setup complete when it is walked again", async () => {
	await world.walk(...everything);
	const commit = world.git("rev-parse", "origin/main");
	const { ending, text } = await world.walk(
		[/number/, "1"],
		suggested,
		...keepSaved,
		[/Should I start it/, "no"],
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
	expect(text).toContain("Please type yes, no or show");
	expect(text).toMatch(/Plan [a-f0-9]{64}/);
	expect(world.github.writes).toEqual([]);
});

it("notices swapped, foreign and incomplete Apps before it saves a key", async () => {
	world.addApp(11, "engineering", { selection: undefined });
	const key = () => world.saveKey("right", engineeringKey);
	const { text } = await world.walk(
		suggested,
		github,
		[/already have an engineering App/, "Iv23abc"],
		[/already have an engineering App/, "11"],
		[/\.pem file/, ""],
		[/open it in your browser/, "what now?"],
		[/open it in your browser/, ""],
		[/\.pem file/, join(world.folder, "none.pem")],
		[/\.pem file/, join(world.project, "package.json")],
		[/\.pem file/, "-----BEGIN RSA PRIVATE KEY-----"],
		[/\.pem file/, () => world.saveKey("wrong", reviewKey)],
		[/\.pem file/, key],
		// Not installed yet, then with the permissions of the other App.
		[/open it in your browser/, ""],
		[
			/look again/,
			() => {
				world.addApp(11, "engineering", {
					permissions: { ...world.apps.get(22)?.permissions },
				});
				return "";
			},
		],
		[/open it in your browser/, ""],
		[
			/look again/,
			() => {
				world.addApp(11, "engineering", { selection: "all" });
				return "";
			},
		],
		[/limit it/, "yes"],
		[/open it in your browser/, ""],
		[
			/look again/,
			() => {
				expect(world.saved.size).toBe(0);
				world.addApp(11, "engineering");
				return "";
			},
		],
		[/delete/, "no"],
		[/already have a review App/, "11"],
	);
	for (const said of [
		"That is the Client ID",
		"I did not use what you typed",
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

it("notices an App from before the switches, which cannot read them", async () => {
	const { actions_variables: _, ...before } =
		world.apps.get(11)?.permissions ?? {};
	world.addApp(11, "engineering", { permissions: before });
	const { text } = await world.walk(
		suggested,
		github,
		[/already have an engineering App/, "11"],
		[/\.pem file/, () => world.saveKey("engineering", engineeringKey)],
		[/open it in your browser/, ""],
		[
			/look again/,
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
	const again = await world.walk(suggested, [/keep both/, ""]);
	expect(again.text).toMatch(/It needs: .*Variables: Read-only/);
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
		expect(text).toContain(`Type the App ID of the ${name} App:`);
		expect(text).toContain(`Drag the .pem file of the ${name} App`);
		expect(text).toContain(`your ${name} App. It is installed on`);
	}
	const again = await world.walk([/number/, "1"], suggested, [/keep both/, ""]);
	expect(again.text).toContain("Your engineering App is App 11");
	expect(again.text).toContain("another review App or key");
});

it("takes a key file wherever somebody drags it in", async () => {
	const engineeringFile = () =>
		`'${world.saveKey("engineering", engineeringKey)}' `;
	const first = await world.walk(
		suggested,
		github,
		// Before the App ID, which it still needs.
		[/already have an engineering App/, engineeringFile],
		[/already have an engineering App/, "11"],
		[/delete/, "no"],
		[/already have a review App/, "22"],
		[/\.pem file/, engineeringFile],
		[/\.pem file/, ""],
		[/open it in your browser/, join(world.folder, "none.pem")],
		[/open it in your browser/, () => world.saveKey("review", reviewKey)],
		[/delete/, "no"],
		[/number/, "1"],
	);
	expect(first.text).toContain("I have the key file engineering.private-key");
	expect(first.text).toContain("There is no file at");
	expect(first.text).toContain("for your review App, App 22");
	expect(world.opened).toEqual([]);

	// Instead of the word, and while an App that is not installed waits for it.
	world.addApp(11, "engineering", { selection: undefined });
	const again = await world.walk(
		suggested,
		github,
		[/keep both/, engineeringFile],
		[/go on with App 11/, ""],
		[
			/open it in your browser/,
			() => {
				world.addApp(11, "engineering");
				return world.saveKey("again", engineeringKey);
			},
		],
		[/delete .*again/, "no"],
	);
	expect(again.text).toContain("Signed in as acme-engineering");
	expect(world.opened).toEqual([]);
});

it("takes a Claude key before its page opens, and none where it shows", async () => {
	const { text } = await world.walk(
		[/use these choices/, claudeKey],
		suggested,
		github,
		...engineering,
		...review,
		[/How do you|number/, claudeKey],
		[/number/, "1"],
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
		[/number/, "1"],
		[/open it in your browser/, ""],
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

	const setup: Answer = [/Type the number/, "1"];
	const declined = await world.walk(setup, suggested, [/color them/, "no"]);
	expect(declined.text).toContain("Nothing was changed on GitHub");
	expect(labels[0]?.color).toBe("c5def5");

	const { text } = await world.walk(
		setup,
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
			/Close them now/,
			() => {
				expect(world.published).not.toContain(workflow);
				world.github.issues.delete(19);
				return "";
			},
		],
		files,
		rule,
		test,
	);
	expect(ending).toBe("finished");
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
		[/Close them now/, ""],
		files,
		rule,
		[/Should I start it/, "no"],
	);
	expect(text).toContain("approved or already under way: #21.");
	expect(text).toContain("no agent starts on them: #19, #20, #22, #23.");
	expect(text).toContain("counts for #19, #20, #22, #23, so no agent");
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

it("says where to look when the factory cannot sign in", async () => {
	world.runConclusion = "failure";
	const { ending, text } = await world.walk(...everything);
	expect(ending).toBe("finished");
	expect(text).toContain("https://github.com/acme/shop/actions/runs/7");
	expect(text).not.toContain("Your software factory is set up");
});

it("has the rule follow another review App", async () => {
	await world.walk(...everything);
	world.addApp(33, "review");
	const { text } = await world.walk(
		[/number/, "1"],
		suggested,
		[/keep both/, ""],
		[/keep both/, "replace"],
		[/go on with App 22/, "33"],
		[/\.pem file/, () => world.saveKey("review", reviewKey)],
		[/delete/, "yes"],
		[/keep it/, ""],
		files,
		[/open it in your browser/, ""],
		[
			/look again/,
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
		[/type again after you edited/, ""],
		github,
		[/already have an engineering App/, "11"],
		[
			/look again/,
			() => {
				world.write(
					".factory/config.yml",
					"autonomyLevel: 3 # mine\nidentities: {engineering: {appId: 11}}\n",
				);
				return "";
			},
		],
		[/\.pem file/, () => world.saveKey("engineering", engineeringKey)],
		[/delete/, "no"],
	);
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
		/look again/,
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
	const { ending, text } = await world.walk(
		...everything.slice(0, everything.indexOf(test)),
		test,
	);
	expect(text).toContain("Your token needs write access to Variables");
	expect(text).toContain("The factory also works without");
	expect(text).not.toContain("environments need a paid plan");
	expect(ending).toBe("finished");
});
