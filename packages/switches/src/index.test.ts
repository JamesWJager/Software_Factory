import { expect, it } from "vitest";
import { type SwitchValue, switchKeeper } from "./index.js";

const changedAt = new Date("2027-03-10T12:00:00Z");
const saying = (...values: (string | undefined)[]) => {
	const asked: string[] = [];
	const keeper = switchKeeper(async (): Promise<SwitchValue | undefined> => {
		const value = values.shift();
		asked.push(value ?? "missing");
		return value === undefined ? undefined : { value, changedAt };
	});
	return { keeper, asked };
};

it("goes on without a switch, and with one that says true", async () => {
	const { keeper } = saying(undefined, "true");
	expect(await keeper.mayWork()).toBeUndefined();
	expect(await keeper.mayWork()).toEqual(changedAt);
	expect(keeper.refusals()).toEqual([]);
});

it("stays with a refusal for the rest of a job", async () => {
	const { keeper, asked } = saying("true", "false", "true");
	await keeper.mayWork();
	await expect(keeper.mayWork()).rejects.toThrow("is turned off");
	await expect(keeper.mayWork()).rejects.toThrow("is turned off");
	expect(keeper.refusals()).toMatchObject([{ reason: "off" }]);
	expect(asked).toEqual(["true", "false"]);
});

it("never answers with a question that was asked before", async () => {
	const answers: ((value: string) => void)[] = [];
	const keeper = switchKeeper(
		() =>
			new Promise((resolve) => {
				answers.push((value) => resolve({ value, changedAt }));
			}),
	);
	const together = [keeper.mayWork(), keeper.mayWork()];
	await Promise.resolve();
	await Promise.resolve();
	expect(answers).toHaveLength(1);
	const later = keeper.mayWork();
	answers[0]?.("true");
	await Promise.all(together);
	answers[1]?.("false");
	await expect(later).rejects.toThrow("is turned off");
});

it("names a value that means nothing, but not all of a long one", async () => {
	const { keeper } = saying("x".repeat(500));
	const error = await keeper.mayWork().catch((error) => error);
	expect(error).toMatchObject({ reason: "unclear" });
	expect(error.message).toContain(`FACTORY_ENABLED is "${"x".repeat(40)}..."`);
	expect(error.message).not.toContain("x".repeat(41));
});

it("closes the switch for one kind of work and leaves the others open", async () => {
	const asked: string[] = [];
	const keeper = switchKeeper(async (name) => {
		asked.push(name);
		return name === "REVIEW_ENABLED"
			? { value: "flase", changedAt }
			: undefined;
	});
	expect(await keeper.mayStart("implementation")).toEqual({});
	expect((await keeper.mayStart("ticket-creation")).refusal).toBeUndefined();
	const { refusal } = await keeper.mayStart("review");
	expect(refusal).toMatchObject({
		reason: "unclear",
		found: { name: "REVIEW_ENABLED", value: "flase", changedAt },
	});
	expect(await keeper.mayWork()).toBeUndefined();
	expect(keeper.refusals()).toEqual([refusal]);
	expect(asked).toEqual([
		"IMPLEMENTATION_ENABLED",
		"TICKET_CREATION_ENABLED",
		"REVIEW_ENABLED",
		"FACTORY_ENABLED",
	]);
});
