import { expect, it } from "vitest";
import { loggable } from "./index.js";

it("keeps words in a log from being obeyed or from hiding anything", () => {
	expect(loggable("x\n::stop-commands::t\r\n##[group]\u001b[2J")).toBe(
		"x\n  : :stop-commands: :t\\u000d\n  # # [group]\\u001b[2J",
	);
});
