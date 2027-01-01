import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
	type Answer,
	everything,
	GuideWorld,
	later,
	suggested,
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

const setup = everything.slice(0, everything.indexOf(later));
/** Picks a way to start, in the order the guide lists them. */
const start = (number: string): Answer => [/number/, number];
const _create: Answer = [/create this ticket/, "yes"];
const turnOn = (answer: string): Answer => [
	/turn the rule .* on now/,
	() => {
		// No other yes may have done it.
		expect(enforcement()).toBe("disabled");
		return answer;
	},
];
/** Picks the last step in the menu, after a setup that is done. */
const comeBack: Answer = [/number/, "3"];
const enforcement = () => world.github.rulesets[0]?.enforcement;
const tickets = () => [...world.github.issues.values()];
const _made = () => tickets().at(-1)?.number ?? 0;

it("offers the rule only for a ticket on which its review App reported", async () => {
	await world.walk(...everything);
	world.github.addIssue(5);
	world.complete(5, 33);
	// Closed by hand, without any change.
	world.github.addIssue(6, { labels: [{ name: "completed" }] });
	world.github.close(6, "owner");
	const other = await world.walk(comeBack, start("3"));
	expect(other.text).not.toContain("went all the way");

	world.github.addIssue(7, { labels: [{ name: "verifying" }] });
	world.meanwhile.push(() => {
		world.move(7, "completed");
		world.github.close(7, "owner");
	});
	const { text } = await world.walk(comeBack, [/Should I follow/, "yes"]);
	expect(text).toContain("found no merged pull request");
	expect(enforcement()).toBe("disabled");
});

it.each([
	[
		"GitHub refuses it",
		() =>
			world.github.refuse(
				...(["PUT", `/rulesets/${world.github.rulesets[0]?.id}`] as const),
				() => ({ status: 403, headers: {}, body: { message: "No rights" } }),
			),
		[() => turnOn("yes")],
		["No rights", 'Set "Enforcement status" to Active', "settings/rules"],
	],
	[
		"it no longer fits",
		() => Object.assign(world.github.rulesets[0] ?? {}, { rules: [] }),
		[],
		["as it is. Go through the setup again", "Make this ruleset require"],
	],
	[
		"GitHub has none",
		() => world.github.rulesets.splice(0),
		[],
		["as it is. Go through the setup again"],
	],
] as const)("leaves the rule alone when %s", async (_, arrange, answers, said) => {
	await world.walk(...everything);
	world.github.addIssue(5);
	world.complete(5);
	arrange();
	const { text } = await world.walk(comeBack, ...answers.map((get) => get()));
	for (const words of said) expect(text).toContain(words);
	expect(enforcement()).not.toBe("active");
});

it("warns where the label can't help people past the rule", async () => {
	await world.walk(...everything);
	world.github.addIssue(5);
	world.complete(5);
	world.repository.private = false;
	const open = await world.walk(comeBack, turnOn("no"));
	expect(open.text).toContain("would most likely be stuck");
	expect(open.text).not.toContain("you let each of those through");

	// A factory from before the label.
	const path = ".github/workflows/software-factory.yml";
	world.write(
		path,
		world.read(path).replaceAll("skip-factory-review", "nothing"),
	);
	world.git("commit", "-qam", "Older");
	world.git("push", "-q", "origin", "main");
	const older = await world.walk(comeBack, turnOn("no"));
	expect(older.text).toContain("would be stuck, because the version");
});

it("keeps to the limits of the factory's own repository", async () => {
	world.becomeFactory();
	world.repository.private = false;
	const team = await world.walk(...setup);
	expect(team.ending).toBe("finished");
	expect(team.text).toContain("This is the factory's own repository");
	expect(team.text).toContain("type the number of Security and answer");
	expect(tickets()).toEqual([]);

	const { text } = await world.walk(
		[/number/, "1"],
		[/use these choices/, "8"],
		[/Security\. /, "enterprise"],
		suggested,
		[/keep both/, ""],
		[/keep both/, ""],
		[/keep it/, ""],
		[/Should I do that/, "yes"],
		[/Should I start it/, "no"],
		start("3"),
	);
	expect(text).toContain("Start with one small ticket");

	world.github.addIssue(5);
	world.complete(5);
	const rule = await world.walk(comeBack);
	expect(rule.text).toContain("The rule stays off here until");
	expect(enforcement()).toBe("disabled");

	world.repository.private = true;
	await world.walk(comeBack, turnOn("yes"));
	expect(enforcement()).toBe("active");
});
