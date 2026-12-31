import { existsSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
	type Answer,
	claudeKey,
	engineeringKey,
	GuideWorld,
	reviewKey,
} from "../../../../tests/support/guide-world.js";

// Each walk runs Git many times, which takes longer on a busy machine.
vi.setConfig({ testTimeout: 30_000 });

let world: GuideWorld;
beforeEach(() => {
	world = new GuideWorld();
	world.addApp(11, "engineering");
	world.addApp(22, "review");
});
afterEach(() => world.remove());

const workflow = ".github/workflows/software-factory.yml";
const installed = [
	".factory/config.yml",
	".factory/factory.lock",
	".factory/installation.json",
	workflow,
];
const suggested: Answer = [/use these choices/, ""];
const github: Answer = [/create this on GitHub/, "yes"];
/** A new App: form, ID, key file, and its deletion. */
const newApp = (
	id: number,
	role: "engineering" | "review",
	key: { privateKey: string },
): Answer[] => [
	[/already have an App/, ""],
	[/open it in your browser/, ""],
	[/Type the App ID/, String(id)],
	[/\.pem file/, () => world.saveKey(role, key)],
	[/delete .*pem/, "yes"],
];
const engineering = newApp(11, "engineering", engineeringKey);
const review = newApp(22, "review", reviewKey);
const claude: Answer[] = [
	[/number/, "1"],
	[/open it in your browser/, ""],
	[/Paste it here/, claudeKey],
];
const files: Answer = [/Should I do that/, "yes"];
const rule: Answer = [/create this on GitHub/, "yes"];
const test: Answer = [/Should I start it/, "yes"];
const everything = [
	suggested,
	github,
	...engineering,
	...review,
	...claude,
	files,
	rule,
	test,
];
const keepSaved: Answer[] = [
	[/keep both/, ""],
	[/keep both/, ""],
	[/keep it/, ""],
];

it("sets a project up from nothing to a factory that signed in", async () => {
	const { ending, text } = await world.walk(...everything);
	expect(ending).toBe("finished");
	expect(text).toContain("Your software factory is set up");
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
		[/use these choices/, "change"],
		...["", "", "2", "", "", "7", "", "", ""].map((a): Answer => [/./, a]),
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
	expect(second.text).toContain("at most $7 for a ticket");
	expect(second.text).toContain("has every setting the factory needs");
	expect(second.text).toContain("Nothing was written to your project");
	expect(world.git("status", "--porcelain")).toBe("");
	expect(world.github.labels).toHaveLength(labels);
	expect(world.github.writes).toHaveLength(writes);

	await world.walk(suggested, [/keep both/, ""], [/keep it/, ""], files, test);
	expect(world.read(".factory/config.yml")).toContain("maxCostPerTicket: 7");
	expect(world.published).toContain(workflow);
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
	expect(text).toContain("You skipped the test");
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
		[/already have an App/, "Iv23abc"],
		[/already have an App/, "11"],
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
		[/already have an App/, "11"],
	);
	for (const said of [
		"That is the Client ID",
		"There is no file at",
		"holds no key of an App",
		"That is the key itself",
		"GitHub does not accept this key for App 11",
		"not installed on acme/shop yet",
		"Contents: Read and write, Issues: Read and write",
		"It looks like the App for the review part",
		"installed on all your repositories",
		"That is the App you already connected",
	])
		expect(text).toContain(said);
	expect(world.saved.size).toBe(1);
	expect(existsSync(join(world.folder, "right.private-key.pem"))).toBe(true);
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

it("uses a pull request where a rule protects the default branch", async () => {
	world.protectMain();
	const answers = [suggested, github, ...engineering, ...review, ...claude];
	const { ending, text } = await world.walk(
		...answers,
		files,
		[/number/, "2"],
		[/open it in your browser/, ""],
		[/once it is merged/, ""],
		// Not merged yet. The person stops for today.
		[/open it in your browser/, ""],
	);
	expect(ending).toBe("stopped");
	expect(text).toContain("GH013");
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
	);
	expect(again.ending).toBe("finished");
	expect(world.git("branch", "--show-current")).toBe("main");
	expect(world.published).toContain(workflow);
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
			/Take the labels off/,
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
	expect(text).toContain("have a label of the factory: #19.");
	expect(text).toContain("it costs nothing but");
});

it("says where to look when the factory cannot sign in", async () => {
	world.runConclusion = "failure";
	const { ending, text } = await world.walk(...everything);
	expect(ending).toBe("finished");
	expect(text).toContain("https://github.com/acme/shop/actions/runs/7");
	expect(text).not.toContain("Your software factory is set up");
});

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

it("finishes a removal that never reached GitHub", async () => {
	await world.walk(...everything);
	world.protectMain();
	const first = await world.walk([/number/, "2"], files);
	expect(first.ending).toBe("stopped");
	expect(world.has(workflow)).toBe(false);
	const { text } = await world.walk(
		[/number/, "2"],
		[/open it in your browser/, ""],
		[
			/once it is merged/,
			() => {
				world.squash(world.git("branch", "--show-current"));
				return "";
			},
		],
	);
	expect(text).toContain("Let's finish");
	expect(world.published).not.toContain(workflow);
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

it("leaves a configuration to the person who wrote it", async () => {
	world.write(".factory/config.yml", "autonomyLevel: 3 # mine\n");
	world.git("add", "-A");
	world.git("commit", "-qm", "Mine");
	world.git("push", "-q", "origin", "main");
	const { text } = await world.walk(
		[/type again after you edited/, ""],
		github,
		[/already have an App/, "11"],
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
		[/open it in your browser/, ""],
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
