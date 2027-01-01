import { createInterface } from "node:readline";
import { styleText } from "node:util";
import { printable } from "../../../../packages/contracts/src/index.js";

/** The person ended the guide. Whatever was finished stays. */
export class Stopped extends Error {}

/** How the guide talks to a person. Tests answer in their place. */
export type Terminal = {
	/** Starts a new part of the walk. */
	heading(text: string): void;
	say(text?: string): void;
	/** Things for the person to do, in order. */
	steps(texts: string[]): void;
	/** Things that belong together, in no order. */
	list(texts: string[]): void;
	/** Shown exactly as it is: commands, addresses and previews. */
	show(text: string): void;
	done(text: string): void;
	warn(text: string): void;
	/** Reads one line. */
	ask(question: string): Promise<string>;
	/** Reads something secret without showing it. */
	askSecret(question: string): Promise<string>;
	/** Drops lines that were typed while nobody asked for anything. */
	dropTyped(): Promise<void>;
};

type Input = NodeJS.ReadStream;
type Output = NodeJS.WriteStream;

/**
 * Breaks a text between words, with the later lines below the first. Names from
 * a project or from GitHub can be in it, so nothing in it controls the terminal.
 */
export function wrap(text: string, width: number, first = "  ", rest = first) {
	const lines: string[] = [];
	let line = first;
	let isEmpty = true;
	for (const word of printable(text).split(" ")) {
		if (!isEmpty && line.length + 1 + word.length > width) {
			lines.push(line);
			line = rest;
			isEmpty = true;
		}
		line += isEmpty ? word : ` ${word}`;
		isEmpty = false;
	}
	return [...lines, line].join("\n");
}

/**
 * Collects what is typed or pasted until Enter. A long token can be copied with
 * the line breaks of the window it was in, so a break inside a paste is dropped.
 */
export function secretReader() {
	let value = "";
	return (chunk: string): { done?: string; stopped?: true } => {
		const text = chunk
			.replaceAll("\u001b[200~", "")
			.replaceAll("\u001b[201~", "");
		const ending = /[\r\n]+$/.test(text);
		for (const character of text) {
			if (character === "\u0003" || character === "\u0004")
				return { stopped: true };
			if (character === "\u007f" || character === "\b")
				value = value.slice(0, -1);
			else if (character >= " ") value += character;
		}
		return ending ? { done: value } : {};
	};
}

export function createTerminal(
	input: Input = process.stdin,
	output: Output = process.stdout,
): Terminal {
	const style = (format: Parameters<typeof styleText>[0], text: string) =>
		styleText(format, text, { stream: output });
	const print = (text: string) => output.write(`${text}\n`);
	const width = () => Math.min(output.columns || 80, 84);
	const marked = (mark: string, text: string) =>
		wrap(text, width(), `  ${mark} `, "    ");
	return {
		heading: (text) =>
			print(`\n${style(["bold", "blue"], wrap(text, width(), ""))}\n`),
		say: (text = "") => print(text && wrap(text, width())),
		steps(texts) {
			for (const [index, text] of texts.entries())
				print(wrap(text, width(), `  ${index + 1}. `, "     "));
		},
		list(texts) {
			for (const text of texts) print(wrap(text, width(), "  - ", "    "));
		},
		show: (text) =>
			print(
				text
					.split("\n")
					.map((line) => line && `    ${printable(line)}`)
					.join("\n"),
			),
		done: (text) => print(marked("✓", text).replace("✓", style("green", "✓"))),
		warn: (text) => print(style("yellow", marked("!", text))),
		ask: (question) =>
			new Promise((resolve, reject) => {
				const reader = createInterface({ input, output });
				let answer: string | undefined;
				reader.on("SIGINT", () => reader.close());
				// Also when the window was closed or the input ended.
				reader.on("close", () => {
					if (answer === undefined) {
						output.write("\n");
						reject(new Stopped());
					} else resolve(answer);
				});
				output.write("\n");
				reader.question(
					`${style("bold", wrap(question, width()))} `,
					(line) => {
						answer = line;
						reader.close();
					},
				);
			}),
		askSecret: (question) =>
			new Promise((resolve, reject) => {
				output.write(`\n${style("bold", wrap(question, width()))} `);
				const read = secretReader();
				const finish = (settle: () => void) => {
					input.off("data", receive);
					input.off("end", stop);
					input.setRawMode(false);
					input.pause();
					output.write("\n");
					settle();
				};
				const stop = () => finish(() => reject(new Stopped()));
				const receive = (chunk: Buffer | string) => {
					const { done, stopped } = read(chunk.toString());
					if (stopped) stop();
					else if (done !== undefined) finish(() => resolve(done));
				};
				// Keeps the terminal from repeating what is typed.
				input.setRawMode(true);
				input.on("data", receive);
				input.on("end", stop);
				input.resume();
			}),
		async dropTyped() {
			// Answers from a file or another program wait on purpose.
			if (!input.isTTY) return;
			const drop = () => {};
			input.on("data", drop);
			input.resume();
			await new Promise((resolve) => setTimeout(resolve, 50));
			input.off("data", drop);
			input.pause();
		},
	};
}
