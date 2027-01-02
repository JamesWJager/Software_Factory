import { printable } from "../../../../packages/contracts/src/index.js";

/** The person ended the guide. Whatever was finished stays. */
export class Stopped extends Error {}

/** Something to choose, with what it means for somebody who has never seen it. */
export type Option = { label: string; about?: string };
export type Menu = {
	question: string;
	options: Option[];
	/**
	 * The option that Enter alone takes, the first one unless named. Never one
	 * that spends, writes, deletes or merges without a yes before it.
	 */
	start?: number;
};
/** What only the person can do, somewhere else than in this window. */
export type Todo = {
	/** Where they do it, such as "on GitHub's website". */
	place: string;
	/** In order. */
	steps: string[];
};

/** How the guide talks to a person. Tests answer in their place. */
export type Terminal = {
	/** Starts a new part of the walk. */
	heading(text: string): void;
	say(text?: string): void;
	/** Things for the person to do elsewhere. Never looks like a choice. */
	todo(todo: Todo): void;
	/** Things that belong together, and that nobody has to do. */
	list(texts: string[]): void;
	/** Shown exactly as it is: commands, addresses and previews. */
	show(text: string): void;
	done(text: string): void;
	warn(text: string): void;
	/**
	 * Lets the person pick one option, and answers with its place in the list.
	 * Nothing that was typed before it appeared counts.
	 */
	choose(menu: Menu): Promise<number>;
	/** Reads one line. The hint says what else is possible, such as only Enter. */
	ask(question: string, hint?: string): Promise<string>;
	/** Reads something secret without showing it. */
	askSecret(question: string): Promise<string>;
};

/**
 * Breaks a text between words, with the later lines below the first. Names from
 * a project or from GitHub can be in it, so nothing in it controls the terminal.
 */
export function wrap(text: string, width: number, first = "", rest = first) {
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

/** Says the order in words, because a number would look like something to type. */
export function orderOf(index: number, count: number) {
	if (count === 1) return "";
	if (index === 0) return "First";
	return index === count - 1 ? "Last" : "Then";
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

/**
 * Finds the one option that somebody means who types instead of using the arrow
 * keys, such as "yes". Anything less clear means none.
 */
export function optionFor(typed: string, options: Option[]) {
	const start = typed.trim().toLowerCase();
	const fitting = options.flatMap(({ label }, index) =>
		start && label.toLowerCase().startsWith(start) ? [index] : [],
	);
	return fitting.length === 1 ? fitting[0] : undefined;
}
