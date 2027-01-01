import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

it("builds without a question that changes a file", () => {
	// Without an answer here, Nx asks in a terminal whether it may collect usage
	// data, and writes the answer into nx.json. The guide then stops, because the
	// factory's files changed. CI never sees the question.
	const { analytics } = JSON.parse(readFileSync("nx.json", "utf8"));
	expect(analytics).toBeTypeOf("boolean");
});
