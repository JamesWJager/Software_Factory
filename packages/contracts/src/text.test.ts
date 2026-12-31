import { expect, it } from "vitest";
import { joinWithin } from "./index.js";

it("joins what fits and says what it leaves out", () => {
	const leftOut = (count: number) => `${count} more`;
	expect(joinWithin(["a", "b"], 10, leftOut)).toBe("a\n\nb");
	expect(joinWithin(["aaa", "bbb", "c"], 9, leftOut)).toBe("aaa\n\n2 more");
	expect(joinWithin([], 0, leftOut)).toBe("");
});
