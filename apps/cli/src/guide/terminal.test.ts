import { PassThrough } from "node:stream";
import { expect, it } from "vitest";
import { machine, opener } from "./machine.js";
import { cleanPath } from "./paths.js";
import { repositoryOf } from "./project.js";
import { createTerminal, Stopped, secretReader, wrap } from "./terminal.js";

/** A terminal somebody types into, which can hide what is typed. */
function window() {
	const input = Object.assign(new PassThrough(), {
		isRaw: false,
		setRawMode(value: boolean) {
			input.isRaw = value;
		},
	});
	const output = Object.assign(new PassThrough(), { columns: 60 });
	let shown = "";
	output.on("data", (chunk) => {
		shown += chunk;
	});
	const terminal = createTerminal(
		input as unknown as NodeJS.ReadStream,
		output as unknown as NodeJS.WriteStream,
	);
	return { input, terminal, shown: () => shown };
}

it("asks one question after the other", async () => {
	const { input, terminal, shown } = window();
	const first = terminal.ask("Your name?");
	input.write("Ada\n");
	expect(await first).toBe("Ada");
	const second = terminal.ask("Sure?");
	input.write("yes\n");
	expect(await second).toBe("yes");
	expect(shown()).toContain("Your name?");
});

it("lets nothing answer that was typed before the question", async () => {
	const { input, terminal } = window();
	input.write("yes\n");
	// Answers from a file or another program wait on purpose.
	await terminal.dropTyped();
	expect(await terminal.ask("Sure?")).toBe("yes");

	Object.assign(input, { isTTY: true });
	input.write("yes\n");
	await terminal.dropTyped();
	const question = terminal.ask("Really?");
	input.write("no\n");
	expect(await question).toBe("no");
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

it("ends when the person presses Ctrl+C or closes the window", async () => {
	const { input, terminal } = window();
	const secret = terminal.askSecret("Paste it:");
	input.write("\u0003");
	await expect(secret).rejects.toBeInstanceOf(Stopped);
	expect(input.isRaw).toBe(false);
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
	expect(wrap("a\u001b[2Jb", 80)).toBe("  a\\u001b[2Jb");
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
