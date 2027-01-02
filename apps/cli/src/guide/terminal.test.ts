import { PassThrough } from "node:stream";
import { stripVTControlCharacters } from "node:util";
import { expect, it, vi } from "vitest";
import { machine, opener } from "./machine.js";
import { cleanPath } from "./paths.js";
import { repositoryOf } from "./project.js";
import { createTerminal } from "./screen.js";
import { type Menu, Stopped, secretReader, wrap } from "./terminal.js";

/** A terminal somebody types into, which can hide what is typed. */
function window({ isTTY = true, rows = 40 } = {}) {
	const input = Object.assign(new PassThrough(), {
		isTTY,
		isRaw: false,
		setRawMode(value: boolean) {
			input.isRaw = value;
		},
	});
	const output = Object.assign(new PassThrough(), { columns: 60, rows });
	let shown = "";
	output.on("data", (chunk) => {
		shown += chunk;
	});
	const terminal = createTerminal(
		input as unknown as NodeJS.ReadStream,
		output as unknown as NodeJS.WriteStream,
	);
	/** Types once the question is there, which drops what came before it. */
	const answer = async (question: string, ...keys: string[]) => {
		await vi.waitFor(() => expect(shown).toContain(question));
		for (const key of keys) {
			input.write(key);
			await new Promise((resolve) => setTimeout(resolve, 5));
		}
	};
	return {
		input,
		terminal,
		answer,
		shown: () => stripVTControlCharacters(shown),
	};
}
/** Longer than the guide waits for the rest of a paste. */
const aMoment = () => new Promise((resolve) => setTimeout(resolve, 80));
const [up, down, enter] = ["\u001b[A", "\u001b[B", "\r"];
const sure: Menu = {
	question: "Sure?",
	options: [
		{ label: "Yes, go on", about: "It costs a dollar" },
		{ label: "No, stop here", about: "Nothing happens" },
	],
	start: 1,
};

it("asks one question after the other", async () => {
	const { answer, terminal, shown } = window();
	const first = terminal.ask("Your name?", "Press only Enter to skip this");
	await answer("Your name?", "Ada", enter);
	expect(await first).toBe("Ada");
	const second = terminal.ask("Your town?");
	await answer("Your town?", enter);
	expect(await second).toBe("");
	expect(shown()).toContain("Press only Enter to skip this");
});

it("lets somebody choose with the arrow keys, and says what each choice means", async () => {
	const { answer, terminal, shown } = window();
	const first = terminal.choose(sure);
	await answer("Sure?", up, enter);
	expect(await first).toBe(0);
	for (const text of ["It costs a dollar", "Nothing happens", "Enter: choose"])
		expect(shown()).toContain(text);
	// No number, because somebody would type it.
	expect(shown()).not.toMatch(/\d/);
	const second = terminal.choose({ ...sure, question: "Really?" });
	await answer("Really?", enter);
	expect(await second).toBe(1);
});

it.each([
	["yes", 0],
	["Y", 0],
	["no", 1],
	["yes, go on", 0],
])("takes somebody at their word who types %s", async (word, index) => {
	const { answer, terminal } = window();
	const question = terminal.choose(sure);
	await answer("Sure?", ...word, enter);
	expect(await question).toBe(index);
});

it.each([
	["a number", "2"],
	["letters that move the mark elsewhere", "jkhl"],
	["another answer", "yes please"],
	["a key that was pasted", "sk-ant-api03-synthetic"],
])("chooses nothing for %s, and does not show it", async (_name, typed) => {
	const { answer, terminal, shown } = window();
	const question = terminal.choose(sure);
	await answer("Sure?", typed, enter);
	await aMoment();
	await answer("I did not use what you typed", down, enter);
	// From the second option, down leads to the first one again.
	expect(await question).toBe(0);
	if (typed.length > 2) expect(shown()).not.toContain(typed);
});

it("lets no later line of a paste answer after the first one was refused", async () => {
	const { input, answer, terminal, shown } = window();
	const question = terminal.choose(sure);
	await answer("Sure?");
	await aMoment();
	// Once at a time, and once in the pieces that some windows make of it.
	input.write("foo\ryes\r");
	for (const piece of ["y", "es", "\r"]) input.write(piece);
	await aMoment();
	expect(shown()).toContain("I did not use what you typed");
	input.write(enter);
	expect(await question).toBe(1);
});

it("leaves no yes marked when somebody clears what they typed", async () => {
	const { answer, terminal } = window();
	const question = terminal.choose(sure);
	await answer("Sure?", "yes", "\u0015", enter);
	expect(await question).toBe(1);
});

it("lets nothing answer that was typed before the question", async () => {
	const { input, terminal, answer } = window();
	input.write("yes\r");
	const question = terminal.choose(sure);
	input.write(`${up}\r`);
	await answer("Sure?", enter);
	expect(await question).toBe(1);
});

it("shows many options in a small window, and explains the marked one", async () => {
	const { answer, terminal, shown } = window({ rows: 14 });
	const options = Array.from({ length: 12 }, (_, index) => {
		const letter = String.fromCharCode(97 + index);
		return { label: `Option ${letter}`, about: `About ${letter}` };
	});
	const question = terminal.choose({ question: "Which?", options });
	await answer("Which?", ...Array(11).fill(down), enter);
	expect(await question).toBe(11);
	expect(shown()).toContain("About l");
});

it("makes things to do look different from a choice", () => {
	const { terminal, shown } = window();
	terminal.todo({
		place: "on GitHub's website",
		steps: [
			"Open the rule.",
			'Set "Enforcement status" to Disabled, which is in the upper part of the page.',
			"Save.",
		],
	});
	expect(shown()).toContain("Your turn, on GitHub's website");
	expect(shown()).toMatch(
		/First {2}Open the rule\.[\s\S]*Then {3}Set[\s\S]*Last {3}Save/,
	);
	expect(shown()).not.toMatch(/\d/);
	for (const line of shown().split("\n")) expect(line.length).toBeLessThan(61);
});

it("lets no text from elsewhere control the terminal", async () => {
	const { terminal, shown, answer } = window();
	const evil = "a\u001b[2Jb";
	terminal.heading(evil);
	terminal.say(evil);
	terminal.list([evil]);
	terminal.show(evil);
	terminal.done(evil);
	terminal.warn(evil);
	terminal.todo({ place: evil, steps: [evil] });
	const options = [{ label: evil, about: evil }];
	const question = terminal.choose({ question: evil, options });
	await answer("Enter: choose", enter);
	await question;
	const text = terminal.ask(`${evil}?`, evil);
	await answer("b?", enter);
	await text;
	expect(shown().match(/a\\u001b\[2Jb/g)?.length).toBeGreaterThan(12);
});

it("hides a secret, and shows the next answer again", async () => {
	const { input, terminal, shown } = window();
	const secret = terminal.askSecret("Paste it:");
	expect(input.isRaw).toBe(true);
	input.write("sk-ant-synthetic");
	input.write("\r");
	expect(await secret).toBe("sk-ant-synthetic");
	expect(input.isRaw).toBe(false);
	expect(shown()).not.toContain("synthetic");
});

it.each([
	"\u0003",
	"\u0004",
])("ends at every question when the person presses %j", async (key) => {
	const { input, answer, terminal } = window();
	const secret = terminal.askSecret("Paste it:");
	input.write(key);
	await expect(secret).rejects.toBeInstanceOf(Stopped);
	expect(input.isRaw).toBe(false);
	const choice = expect(terminal.choose(sure)).rejects.toBeInstanceOf(Stopped);
	await answer("Sure?", key);
	await choice;
	const text = expect(terminal.ask("Name?")).rejects.toBeInstanceOf(Stopped);
	await answer("Name?", "A", key);
	await text;
	expect(input.isRaw).toBe(false);
	// Also in the moment in which typed answers are dropped.
	const next = expect(terminal.choose(sure)).rejects.toBeInstanceOf(Stopped);
	input.write(key);
	await next;
});

it("ends when the window is closed, and not at Escape", async () => {
	const { input, answer, terminal } = window();
	const choice = terminal.choose(sure);
	await answer("Sure?", "\u001b");
	await new Promise((resolve) => setTimeout(resolve, 100));
	await answer("Sure?", enter);
	expect(await choice).toBe(1);
	const question = terminal.ask("Your name?");
	input.end();
	await expect(question).rejects.toBeInstanceOf(Stopped);
});

it("joins a token that was copied over several lines", () => {
	const read = secretReader();
	expect(read("\u001b[200~abc\r\ndef\u001b[201~")).toEqual({});
	expect(read("x\u007f")).toEqual({});
	expect(read("\r")).toEqual({ done: "abcdef" });
	expect(secretReader()("whole\n")).toEqual({ done: "whole" });
});

it("breaks lines between words and shows no control characters", () => {
	expect(wrap("one two three", 9, "1. ", "   ")).toBe(
		"1. one\n   two\n   three",
	);
	expect(wrap("a\u001b[2Jb", 80)).toBe("a\\u001b[2Jb");
});

it.each([
	["linux", "/keys/my\\ app.pem ", "/keys/my app.pem"],
	["linux", "'/keys/my app.pem'", "/keys/my app.pem"],
	["darwin", "~/Downloads/a.pem", "/home/ada/Downloads/a.pem"],
	["win32", "C:\\Users\\ada\\a.pem", "C:\\Users\\ada\\a.pem"],
	["win32", '"C:\\My Files\\a.pem"', "C:\\My Files\\a.pem"],
	["win32", "& 'C:\\My Files\\a.pem'", "C:\\My Files\\a.pem"],
] as const)("on %s, reads a dragged file %s", (platform, typed, path) => {
	const clean = cleanPath(typed, { platform, home: "/home/ada" });
	// The home folder is joined the way of the computer that runs the test.
	expect(clean.startsWith("\\home") ? clean.replaceAll("\\", "/") : clean).toBe(
		path,
	);
});

it("runs a program and hands it a secret outside of its arguments", async () => {
	const hash = await machine.run("git", ["hash-object", "--stdin"], {
		input: "a secret\n",
	});
	expect(hash).toMatchObject({ code: 0, stderr: "" });
	expect(hash.stdout.trim()).toMatch(/^[a-f0-9]{40}$/);
	const failed = await machine.run("git", ["no-such-command"]);
	expect(failed.code).toBe(1);
	expect(failed.stderr).toContain("no-such-command");
});

it("opens a page without a shell on every system", () => {
	const page = "https://github.com/settings/apps/new?name=a&public=false";
	expect(opener("win32", false, page)).toEqual([
		"rundll32",
		["url.dll,FileProtocolHandler", page],
	]);
	expect(opener("darwin", false, page)).toEqual(["open", [page]]);
	expect(opener("linux", false, page)).toEqual(["xdg-open", [page]]);
	expect(opener("linux", true, page)).toEqual(["explorer.exe", [page]]);
});

it.each([
	["https://github.com/acme/shop.git", "acme/shop"],
	["https://github.com/acme/shop", "acme/shop"],
	["https://ada@github.com/acme/my.shop.git\n", "acme/my.shop"],
	["git@github.com:acme/shop.git", "acme/shop"],
	["ssh://git@github.com/acme/shop.git", "acme/shop"],
	["https://example.com/github.com/acme/shop", undefined],
	["https://github.com.example.com/acme/shop", undefined],
	["", undefined],
])("reads the repository from %s", (address, repository) => {
	expect(repositoryOf(address)).toBe(repository);
});
