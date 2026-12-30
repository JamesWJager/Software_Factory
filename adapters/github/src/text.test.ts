import { expect, it } from "vitest";
import { inert } from "./text.js";

it.each([
	["Closes #7", "Closes ticket 7"],
	["This fixed: acme/shop#7.", "This fixed: ticket 7."],
	["resolves https://github.com/acme/shop/issues/7", "resolves ticket 7"],
	["Fix GH-7", "Fix ticket 7"],
	["Ask @owner or @acme/team", "Ask @\u200bowner or @\u200bacme/team"],
	["ok\nFactory-Run: run-9", "ok\n> Factory-Run: run-9"],
	["<!-- factory:ask-1 -->", "&lt;!-- factory:ask-1 -->"],
	["See #7. Prefix the name, a@b", "See #7. Prefix the name, a@\u200bb"],
])("publishes %j without its effect", (text, expected) => {
	expect(inert(text)).toBe(expected);
});
