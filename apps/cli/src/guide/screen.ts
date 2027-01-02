import { styleText } from "node:util";
import {
	isCancel,
	SelectPrompt,
	settings,
	wrapTextWithPrefix,
} from "@clack/core";
import {
	formatInstructionFooter,
	limitOptions,
	note,
	S_BAR,
	S_BAR_H,
	S_CONNECT_LEFT,
	S_RADIO_ACTIVE,
	S_RADIO_INACTIVE,
	S_WARN,
	symbol,
	symbolBar,
	text as textPrompt,
} from "@clack/prompts";
import { printable } from "../../../../packages/contracts/src/index.js";
import {
	type Menu,
	optionFor,
	orderOf,
	Stopped,
	secretReader,
	type Terminal,
	wrap,
} from "./terminal.js";

type Input = NodeJS.ReadStream;
type Output = NodeJS.WriteStream;
type Style = Parameters<typeof styleText>[0];

// Clack also moves with letters and stops at Escape. Whoever types or pastes an
// answer must not move the mark or end the guide. Only Ctrl+C and Ctrl+D stop.
const stopping = ["\u0003", "\u0004"];
for (const key of ["h", "j", "k", "l", "escape"]) settings.aliases.delete(key);
for (const key of stopping) settings.aliases.set(key, "cancel");

/** With more options than this, only the marked one shows what it means. */
const fewOptions = 6;
const arrows = ["up", "down", "left", "right"];
/** Longer than anybody takes between the parts of one paste. */
const burst = 50;
const keys = ["↑/↓: move", "Enter: choose", "Ctrl+C: stop"];

/**
 * What a person sees and types, drawn with Clack. Only commands that talk with a
 * person load this file, so nothing of Clack runs on GitHub Actions.
 */
export function createTerminal(
	input: Input = process.stdin,
	output: Output = process.stdout,
): Terminal {
	const style = (format: Style, text: string) =>
		styleText(format, text, { stream: output });
	const print = (text: string) => output.write(`${text}\n`);
	/** Long lines are hard to read, and what Clack draws takes three columns. */
	const width = () => Math.min(output.columns || 80, 88) - 3;
	const bar = () => style("gray", S_BAR);
	/** Text beside the line that holds a walk together. */
	const beside = (text: string, mark = bar()) =>
		text
			.split("\n")
			.map((line, index) => `${index ? bar() : mark}  ${line}`.trimEnd())
			.join("\n");

	/** Drops what was typed while nobody asked for anything. */
	async function dropTyped() {
		// Another program that answers writes ahead on purpose.
		if (!input.isTTY) return;
		let isStopped = false;
		const drop = (chunk: Buffer | string) => {
			if (stopping.some((key) => chunk.includes(key))) isStopped = true;
		};
		// Otherwise a line without its Enter would stay and reach the question.
		input.setRawMode(true);
		input.on("data", drop);
		input.resume();
		await new Promise((resolve) => setTimeout(resolve, burst));
		input.off("data", drop);
		input.pause();
		input.setRawMode(false);
		if (isStopped) throw new Stopped();
	}

	async function choose({ question, options, start = 0 }: Menu) {
		await dropTyped();
		let typed = "";
		/** When something arrived last that belongs to what was refused. */
		let refused = Number.NEGATIVE_INFINITY;
		/** A later line of the same paste must not answer after the first one. */
		const isRest = () => {
			if (performance.now() - refused > burst) return false;
			refused = performance.now();
			return true;
		};
		const isShort = options.length <= fewOptions;
		const prompt = new SelectPrompt({
			input,
			output,
			options: options.map((option, value) => ({ ...option, value })),
			initialValue: start,
			validate() {
				const isUnclear =
					isRest() || (typed && optionFor(typed, options) === undefined);
				typed = "";
				if (isUnclear) refused = performance.now();
				return isUnclear
					? "I did not use what you typed. Move with the arrow keys, then press Enter."
					: undefined;
			},
			render() {
				const isOver = this.state === "submit" || this.state === "cancel";
				const title = wrapTextWithPrefix(
					output,
					style("bold", wrap(question, width())),
					`${symbolBar(this.state)}  `,
					`${symbol(this.state)}  `,
				);
				const chosen = options[this.cursor]?.label ?? "";
				if (isOver)
					return [
						bar(),
						title,
						beside(
							this.state === "submit"
								? style("dim", wrap(chosen, width()))
								: style("dim", "Stopped"),
						),
					].join("\n");
				const side = `${symbolBar(this.state)}  `;
				const footer = [
					...(this.state === "error"
						? [`${side}${style("yellow", this.error)}`]
						: []),
					...formatInstructionFooter([keys.join("   ")], true, output),
				];
				const lines = limitOptions({
					output,
					options,
					cursor: this.cursor,
					columnPadding: 3,
					rowPadding: title.split("\n").length + footer.length + 3,
					style: ({ label, about }, isActive) =>
						[
							isActive
								? `${style("green", S_RADIO_ACTIVE)} ${style("bold", wrap(label, width() - 2, "", "  "))}`
								: `${style("dim", S_RADIO_INACTIVE)} ${wrap(label, width() - 2, "", "  ")}`,
							...(about && (isShort || isActive)
								? [style("dim", wrap(about, width(), "    "))]
								: []),
						].join("\n"),
				});
				return [
					bar(),
					title,
					...lines.map((line) => side + line),
					side.trimEnd(),
					...footer,
					"",
				].join("\n");
			},
		});
		prompt.on("key", (character: string | undefined, { name }) => {
			if (name === "return") return;
			if (name !== undefined && arrows.includes(name)) {
				// It moved the mark, which counts from now on.
				typed = "";
				return;
			}
			if (isRest()) typed = "";
			else if (name === "backspace") typed = typed.slice(0, -1);
			else if (character && character >= " ") typed += character;
			else typed = "";
			// Something that is not clear any more must not leave a yes marked.
			const found = optionFor(typed, options) ?? start;
			prompt.cursor = found;
			prompt.value = found;
		});
		const answer = await prompt.prompt();
		if (isCancel(answer) || answer === undefined) throw new Stopped();
		return answer;
	}

	return {
		heading(text) {
			const title = printable(text);
			const line = S_BAR_H.repeat(Math.max(width() - title.length - 2, 3));
			print(
				`${bar()}\n${bar()}\n${style("cyan", `${S_CONNECT_LEFT}${S_BAR_H}`)} ${style(["bold", "cyan"], title)} ${style("cyan", line)}`,
			);
		},
		say: (text = "") =>
			print(text ? `${bar()}\n${beside(wrap(text, width()))}` : bar()),
		todo({ place, steps }) {
			const indent = steps.length > 1 ? 7 : 0;
			const lines = steps.map((step, index) => {
				const text = wrap(step, width() - 3 - indent);
				const label = orderOf(index, steps.length).padEnd(indent);
				return text
					.split("\n")
					.map((line, row) =>
						row ? " ".repeat(indent) + line : style("yellow", label) + line,
					)
					.join("\n");
			});
			note(
				lines.join("\n"),
				style(["bold", "yellow"], `Your turn, ${printable(place)}`),
				{ output, format: (line) => line },
			);
		},
		list(texts) {
			for (const text of texts) print(beside(wrap(text, width(), "- ", "  ")));
		},
		// Without the line at the side, so that it can be copied.
		show: (text) =>
			print(
				text
					.split("\n")
					.map((line) => line && `     ${printable(line)}`)
					.join("\n"),
			),
		done: (text) => print(beside(wrap(text, width()), style("green", "✓"))),
		warn: (text) =>
			print(
				`${bar()}\n${beside(
					wrap(text, width())
						.split("\n")
						.map((line) => style("yellow", line))
						.join("\n"),
					style("yellow", S_WARN),
				)}`,
			),
		choose,
		async ask(question, hint) {
			const message = [
				style("bold", wrap(question, width())),
				...(hint ? [style("dim", wrap(hint, width()))] : []),
			].join("\n");
			const answer = await textPrompt({ message, input, output });
			if (isCancel(answer)) throw new Stopped();
			return answer;
		},
		askSecret: (question) =>
			new Promise((resolve, reject) => {
				print(
					`${bar()}\n${beside(style("bold", wrap(question, width())), symbol("active"))}`,
				);
				output.write(`${bar()}  `);
				const read = secretReader();
				const finish = (settle: () => void) => {
					input.off("data", receive);
					input.off("end", stop);
					if (input.isTTY) input.setRawMode(false);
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
				if (input.isTTY) input.setRawMode(true);
				input.on("data", receive);
				input.on("end", stop);
				input.resume();
			}),
	};
}
