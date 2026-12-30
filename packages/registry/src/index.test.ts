import { expect, it } from "vitest";
import { registry, resolve } from "./index.js";

it("loads the reference team and resolves planning dependencies", () => {
	const team = registry(process.cwd());
	expect(team.agents).toHaveLength(12);
	expect(team.agents.find((a) => a.id === "architect")?.skills).toEqual(
		expect.arrayContaining(["grilling", "domain-modeling", "grill-with-docs"]),
	);
});
it("loads shared dependencies once", () =>
	expect(resolve(["a", "b"], new Set(["a", "b"]), { a: ["b"] })).toEqual([
		"b",
		"a",
	]));
it("rejects a missing dependency", () =>
	expect(() => resolve(["a"], new Set(["a"]), { a: ["b"] })).toThrow(
		"Missing skill: b",
	));
it("rejects a cycle", () =>
	expect(() => resolve(["a"], new Set(["a"]), { a: ["a"] })).toThrow(
		"Circular",
	));
