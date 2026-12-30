import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect, it } from "vitest";

it("resolves local documentation links", () => {
	for (const path of [
		...readdirSync(".").filter((p) => p.endsWith(".md")),
		...readdirSync("docs", { recursive: true, encoding: "utf8" })
			.filter((p) => p.endsWith(".md"))
			.map((p) => join("docs", p)),
	]) {
		for (const match of readFileSync(path, "utf8").matchAll(
			/\]\(([^)#\s]+)(?:#[^)]*)?\)/g,
		)) {
			const target = match[1] ?? "";
			if (!target.includes(":"))
				expect(
					existsSync(join(dirname(path), target)),
					path + " -> " + target,
				).toBe(true);
		}
	}
});
