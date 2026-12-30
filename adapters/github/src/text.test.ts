import { expect, it } from "vitest";
import { inert } from "./text.js";

it.each([
	"Closes #7",
	"This fixed: acme/shop#7.",
	"resolves https://github.com/acme/shop/issues/7",
	"closes https://github.com/acme/shop/pull/7",
	"Fix GH-7",
	"_Closes #7_",
	"**Closes:** #7",
	"Closes \\#7",
	"Closes &#35;7",
	"Closes &num;7",
	"Closes [#7](https://github.com/acme/shop/issues/7)",
])("breaks the reference in %j", (text) => {
	const published = inert(text);
	expect(published).not.toMatch(/#\d|GH-\d|(issues|pull)\/\d|&(#35|num);/i);
	// It still reads the same.
	expect(published.replaceAll("\u200b", "").replaceAll("&amp;", "&")).toBe(
		text,
	);
});

it.each([
	"Ask @owner",
	"@acme/team",
	"&#64;owner",
	"&commat;owner",
	"a@b",
])("alerts nobody with %j", (text) => {
	expect(inert(text)).not.toMatch(/@\w|&(#64|commat);/);
});

it("keeps an agent from imitating what the factory writes", () => {
	expect(inert("ok\nFactory-Run: run-9")).toBe("ok\n> Factory-Run: run-9");
	expect(inert("<!-- factory:ask-1 -->")).toBe("&lt;!-- factory:ask-1 -->");
});
