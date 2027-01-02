import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
	type Answer,
	beforeLastStep,
	comeBack,
	everything,
	factoryRevision,
	files,
	GuideWorld,
	keepSaved,
	later,
	pick,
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

const turnOn = (answer: string): Answer => [/turn the rule .* on now/, answer];
const enforcement = () => world.github.rulesets[0]?.enforcement;
/** A project that is set up, and has a ticket that worked. */
async function worked() {
	await world.walk(...everything);
	world.github.addIssue(5);
	world.complete(5);
}

it("asks for the rule on its own, and leaves it off without a yes", async () => {
	await worked();
	const { text } = await world.walk(comeBack, turnOn("no"));
	expect(text).toContain("Ticket #5 went all the way");
	expect(text).toContain("yours included");
	expect(text).toContain("with the label skip-factory-review");
	expect(text).toContain("is off, so a pull request can be merged");
	expect(enforcement()).toBe("disabled");

	await world.walk(comeBack, turnOn("yes"));
	expect(enforcement()).toBe("active");
	const done = await world.walk(comeBack);
	expect(done.text).toContain("Nothing is left to do");
});

it("offers the rule only after a pull request on which its review App reported", async () => {
	await world.walk(...everything);
	// By another App, closed without a change, and closed as not planned.
	world.github.addIssue(5);
	world.complete(5, 33);
	world.github.addIssue(6, { labels: [{ name: "completed" }] });
	world.github.close(6, "owner");
	world.github.addIssue(7);
	world.complete(7);
	Object.assign(world.github.issues.get(7) ?? {}, {
		state_reason: "not_planned",
	});
	const other = await world.walk(comeBack, later);
	expect(other.text).not.toContain("went all the way");

	world.github.addIssue(8, { labels: [{ name: "verifying" }] });
	world.meanwhile.push(() => {
		world.move(8, "completed");
		world.github.close(8, "owner");
	});
	const { text } = await world.walk(comeBack, pick("Follow #"));
	expect(text).toContain("Ticket #8 is done");
	expect(text).toContain("found no merged pull request");
	expect(text).toContain("Try another small ticket");
	expect(enforcement()).toBe("disabled");
});

it("counts a ticket that a person checked and closed, as the factory asks without checks", async () => {
	await world.walk(...everything);
	world.github.addIssue(5, { labels: [{ name: "verifying" }] });
	world.deliver(5, { merged: true });
	world.meanwhile.push(
		() => world.move(5, "ready-for-human"),
		() => world.github.close(5, "owner"),
	);
	const { text } = await world.walk(comeBack, pick("Follow #"), turnOn("no"));
	expect(text).toContain("needs you to take over");
	const again = await world.walk(comeBack, turnOn("yes"));
	expect(again.text).toContain("Ticket #5 went all the way");
});

it.each([
	[
		"it no longer fits",
		() => Object.assign(world.github.rulesets[0] ?? {}, { rules: [] }),
		"Make this ruleset require",
	],
	[
		"it is gone",
		() => world.github.rulesets.splice(0),
		"is missing. Go through the setup again",
	],
	[
		"GitHub offers none",
		() =>
			world.github.refuse("GET", "/rulesets", () => ({
				status: 403,
				headers: {},
				body: { message: "Upgrade to GitHub Pro" },
			})),
		"GitHub does not offer rulesets here",
	],
])("does not ask for the rule when %s", async (_, arrange, said) => {
	await worked();
	arrange();
	const { text, ending } = await world.walk(comeBack);
	expect(ending).toBe("finished");
	expect(text).toContain("I can't turn on the rule");
	expect(text).toContain(said);
});

it("says what GitHub has after an attempt that failed", async () => {
	await worked();
	const path = `/rulesets/${world.github.rulesets[0]?.id}`;
	world.github.breakNext("PUT", path);
	const off = await world.walk(comeBack, turnOn("yes"));
	expect(off.text).toContain("The rule is still off");
	expect(off.text).toContain('Set "Enforcement status" to Active');

	world.github.loseAnswerTo("PUT", path);
	const on = await world.walk(comeBack, turnOn("yes"));
	expect(enforcement()).toBe("active");
	expect(on.text).toContain('The rule "Software Factory" is on now');
	expect(on.text).not.toContain("is off");

	Object.assign(world.github.rulesets[0] ?? {}, { enforcement: "disabled" });
	world.github.keepsRules = false;
	const changed = await world.walk(comeBack, turnOn("yes"));
	expect(changed.text).toContain("changed more than that");
	expect(changed.text).toContain("Look at the rule");
});

it("looks again when something changed while the question waited", async () => {
	await worked();
	const { text } = await world.walk(comeBack, [
		/turn the rule .* on now/,
		() => {
			Object.assign(world.github.rulesets[0] ?? {}, { rules: [] });
			return "yes";
		},
	]);
	expect(text).toContain("changed meanwhile");
	expect(text).toContain("I can't turn on the rule");
	expect(enforcement()).toBe("disabled");
});

it("does not ask for the rule when the factory was turned off meanwhile", async () => {
	await world.walk(...everything);
	world.github.addIssue(5, { labels: [{ name: "verifying" }] });
	world.meanwhile.push(() => {
		world.complete(5);
		world.github.variables.put("FACTORY_ENABLED", "false");
	});
	const { text } = await world.walk(comeBack, pick("Follow #"));
	expect(text).toContain("Ticket #5 is done");
	expect(text).toContain("The factory is turned off");
});

it("still finds a ticket that worked after another one was deleted", async () => {
	await worked();
	world.github.addIssue(9);
	world.complete(9);
	world.github.issues.delete(9);
	const { text } = await world.walk(comeBack, turnOn("no"));
	expect(text).toContain("Ticket #5 went all the way");
});

/** Another version of the factory is at work than the one of this guide. */
function changeWorkflow(from: string, to: string) {
	const path = ".github/workflows/software-factory.yml";
	world.write(path, world.read(path).replaceAll(from, to));
	world.git("commit", "-qam", "Another version");
	world.git("push", "-q", "origin", "main");
}

it("says how people get past the rule in a public repository", async () => {
	await worked();
	world.repository.visibility = "public";
	const open = await world.walk(comeBack, turnOn("no"));
	expect(open.text).toContain("with the label skip-factory-review");
	expect(open.text).toContain("also write any comment on the pull request");
	expect(open.text).toContain("can't help pull requests from forks");

	changeWorkflow(factoryRevision, "0".repeat(40));
	const other = await world.walk(comeBack, turnOn("no"));
	expect(other.text).toContain("could be stuck");
	expect(other.text).not.toContain("you let each of those through");

	// A factory from before the label has no way in any repository.
	world.repository.visibility = "private";
	changeWorkflow("skip-factory-review", "nothing");
	const older = await world.walk(comeBack, turnOn("no"));
	expect(older.text).toContain("would be stuck, because the version");
});

it("keeps to the limits of the factory's own repository", async () => {
	world.becomeFactory();
	world.repository.visibility = "public";
	const team = await world.walk(...beforeLastStep);
	expect(team.ending).toBe("finished");
	expect(team.text).toContain("This is the factory's own repository");
	expect(team.text).toContain("choose Security and then Enterprise");
	expect(world.github.issues.size).toBe(0);

	const { text } = await world.walk(
		pick("Go through the setup"),
		[/Do these choices fit/, "Security"],
		[/Security: /, "enterprise"],
		suggested,
		...keepSaved,
		files,
		[/Should I start it/, "no"],
		later,
	);
	expect(text).toContain("Start with one small ticket");

	world.github.addIssue(5);
	world.complete(5);
	changeWorkflow(factoryRevision, "0".repeat(40));
	const rule = await world.walk(comeBack);
	expect(rule.text).toContain("I leave the rule off until the label is sure");
	expect(enforcement()).toBe("disabled");

	changeWorkflow("0".repeat(40), factoryRevision);
	await world.walk(comeBack, turnOn("yes"));
	expect(enforcement()).toBe("active");
});
