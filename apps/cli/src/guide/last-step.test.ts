import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
	type Answer,
	claude,
	engineering,
	everything,
	files,
	GuideWorld,
	github,
	later,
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

const setup = everything.slice(0, everything.indexOf(later));
/** Picks a way to start, in the order the guide lists them. */
const start = (number: string): Answer => [/number/, number];
const create: Answer = [/create this ticket/, "yes"];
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
const made = () => tickets().at(-1)?.number ?? 0;

it("leads from the setup to a ticket that worked and an active rule", async () => {
	world.meanwhile.push(
		// The test run of the factory.
		() => {},
		() => world.move(made(), "in-progress"),
		() => world.move(made(), "in-review"),
		() => {
			world.deliver(made());
			world.move(made(), "ready-to-merge");
		},
		() => world.move(made(), "verifying"),
		() => world.complete(made()),
	);
	const { ending, text } = await world.walk(
		...setup,
		start("1"),
		[
			/create this ticket/,
			() => {
				expect(tickets()).toEqual([]);
				return "yes";
			},
		],
		turnOn("yes"),
	);
	expect(ending).toBe("finished");
	expect(text).toContain("up to $5 of AI for this ticket");
	expect(text).toContain("no more than $25 in a month");
	expect(text).not.toContain("everybody can read it");
	for (const news of ["An agent writes", "checks the change", "It is merged"])
		expect(text).toContain(news);
	expect(text).toContain(`https://github.com/acme/shop/pull/${900 + made()}`);
	expect(tickets()).toMatchObject([
		{
			title: "Add a README",
			body: expect.stringContaining("## Acceptance criteria\n\n- [ ] "),
		},
	]);
	expect(enforcement()).toBe("active");
	expect(text).toContain("yours included");
	expect(text).toContain("with the label skip-factory-review");
	expect(text).toContain("Nothing is left to do");
});

it("creates nothing and turns nothing on without a yes", async () => {
	const { ending, text } = await world.walk(
		...setup,
		start("1"),
		[/create this ticket/, "no"],
		start("3"),
	);
	expect(ending).toBe("finished");
	expect(tickets()).toEqual([]);
	expect(enforcement()).toBe("disabled");
	expect(text).toContain("Start with one small ticket");
	expect(text).toContain("offer you the merge rule then");

	world.github.addIssue(5);
	world.complete(5);
	const again = await world.walk(comeBack, turnOn("no"));
	expect(again.text).toContain("Ticket #5 went all the way");
	expect(again.text).toContain("is off, so a pull request can be merged");
	expect(enforcement()).toBe("disabled");
});

it("lets somebody stop, and goes on where the ticket is by then", async () => {
	world.meanwhile.push(
		() => {},
		() => {
			throw new Error("The window was closed");
		},
	);
	await expect(world.walk(...setup, start("1"), create)).rejects.toThrow(
		"window was closed",
	);
	const [ticket] = tickets();
	expect(ticket?.labels).toEqual([{ name: "ready-for-agent" }]);

	// Another ticket is not offered while this one is under way.
	world.move(made(), "needs-info");
	world.meanwhile.push(() => world.move(made(), "in-progress"));
	world.meanwhile.push(() => world.move(made(), "ready-for-human"));
	const waiting = await world.walk(comeBack, [/Should I follow/, "yes"]);
	expect(waiting.text).toContain("The factory has a question");
	expect(waiting.text).toContain("could not finish it");
	expect(waiting.text).toContain(`When ticket #${made()} is done, start`);
	expect(tickets()).toHaveLength(1);

	world.complete(made());
	const { text } = await world.walk(comeBack, turnOn("yes"));
	expect(text).toContain("went all the way");
	expect(enforcement()).toBe("active");

	const done = await world.walk(comeBack);
	expect(done.ending).toBe("finished");
	expect(done.text).toContain("Nothing is left to do");
});

it("keeps looking while GitHub does not answer, but not for ever", async () => {
	await world.walk(...everything);
	world.meanwhile.push(
		() => world.move(made(), "in-progress"),
		() => {
			for (let request = 0; request < 4; request++)
				world.github.failures.push(() => Error("socket hang up"));
		},
		...Array(3).fill(() => {}),
		() => world.move(made(), "ready-for-agent"),
	);
	const { text, ending } = await world.walk(comeBack, start("1"), create);
	expect(ending).toBe("finished");
	expect(text).toContain("It waits for an agent again. A comment");
	expect(text).toContain("Nothing has changed for two hours");
});

it("writes down a ticket of the person's own", async () => {
	world.repository.private = false;
	world.write("README.md", "Shop");
	world.write(".github/CONTRIBUTING.md", "Welcome");
	world.git("add", "-A");
	world.git("commit", "-qm", "Words");
	world.git("push", "-q", "origin", "main");
	const { text } = await world.walk(
		...setup,
		// Both files of the suggestions are there, so it suggests none.
		start("1"),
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
	github.addIssue(7, { title: "Old words", labels: [{ name: "bug" }] });
	github.addIssue(8, { state: "closed" });
	const { text } = await world.walk(
		comeBack,
		start("3"),
		[/number of the ticket/, "8"],
		[/number of the ticket/, "70"],
		[/number of the ticket/, "#7"],
		[
			/factory start on #7/,
			() => {
				github.addIssue(7, { title: "New words", labels: [{ name: "bug" }] });
				return "yes";
			},
		],
		[
			/factory start on #7/,
			() => {
				expect(github.timeline.get(7)).toBeUndefined();
				return "yes";
			},
		],
	);
	expect(text.match(/not the number of an open ticket/g)).toHaveLength(2);
	expect(text).toContain("by reporter. Read all of it");
	expect(text).toContain("Somebody changed the ticket just now");
	expect(text).toContain("New words");
	expect(github.issues.get(7)?.labels).toEqual([
		{ name: "bug" },
		{ name: "ready-for-agent" },
	]);
});

it("notices a label that the factory would not count", async () => {
	world.github.writesVia = { id: 77, slug: "helper" };
	const { text } = await world.walk(
		...setup,
		start("1"),
		create,
		[/open it in your browser/, ""],
		[
			/look again/,
			() => {
				world.github.label(made(), "ready-for-agent", "owner");
				return "";
			},
		],
	);
	expect(text).toContain("so the factory does not count it");
	expect(text).toContain("I follow ticket");
});

it("says what to do where GitHub takes no ticket", async () => {
	await world.walk(...everything);
	world.github.refuse("POST", "/issues", () => ({
		status: 410,
		headers: {},
		body: { message: "Issues has been disabled in this repository." },
	}));
	const { text, ending } = await world.walk(comeBack, start("1"), create);
	expect(ending).toBe("finished");
	expect(text).toContain("Issues has been disabled");
	expect(text).toContain("Start with one small ticket");
});

it("offers no ticket and no rule where the chosen level has none", async () => {
	const { text: first } = await world.walk(
		[/use these choices/, "1"],
		[/What it does\. /, "2"],
		suggested,
		github,
		...engineering,
		...claude,
		files,
		test,
		start("1"),
		create,
	);
	expect(first).not.toContain("merge rule then");
	world.complete(made());
	const { text } = await world.walk(comeBack);
	expect(text).toContain("went all the way");
	expect(text).toContain("Nothing is left to do");
	expect(world.github.rulesets).toEqual([]);

	const config = world.read(".factory/config.yml");
	world.write(
		".factory/config.yml",
		config.replace("autonomyLevel: 2", "autonomyLevel: 1"),
	);
	world.git("commit", "-qam", "Only plan");
	world.git("push", "-q", "origin", "main");
	const plans = await world.walk(comeBack);
	expect(plans.text).toContain("works on no ticket");
});
