import type { Machine } from "./machine.js";
import { Stopped, type Terminal } from "./terminal.js";

export type Problem = {
	text: string;
	/** What to do about it, in order. */
	steps?: string[];
	/** Lines a file has to hold. */
	lines?: string;
	/** Commands to run, in another window. */
	commands?: string[];
	page?: string;
};

/** Ways to walk with a person, built on what a terminal and a computer can do. */
export function createWalk(terminal: Terminal, machine: Machine) {
	const { say, ask, warn, show, steps } = terminal;
	const isYes = (answer: string) => /^y(es)?$/i.test(answer.trim());
	const isNo = (answer: string) => /^no?$/i.test(answer.trim());

	const pause = async (text: string) => {
		await ask(text);
	};

	/** Asks until the answer is clear, so a slip never counts as a yes. */
	async function confirm(question: string): Promise<boolean> {
		for (;;) {
			const answer = await ask(`${question} (yes or no)`);
			if (isYes(answer)) return true;
			if (isNo(answer)) return false;
			warn("Please type yes or no.");
		}
	}

	/** The one approval of something exact. `details` shows all of it. */
	async function approve(question: string, details: () => string) {
		for (;;) {
			const answer = await ask(
				`${question} Type yes or no, or show to see every detail first:`,
			);
			if (isYes(answer)) return true;
			if (isNo(answer)) return false;
			if (/^show$/i.test(answer.trim())) {
				say();
				show(details());
				say();
			} else warn("Please type yes, no or show.");
		}
	}

	/**
	 * Enter goes on, and one word does something else. Any other answer could mean
	 * either, so it asks again. Returns whether the word was typed.
	 */
	async function orType(question: string, word: string): Promise<boolean> {
		for (;;) {
			const answer = (await ask(question)).trim();
			if (!answer) return false;
			if (answer.toLowerCase() === word) return true;
			warn(`Please type only the word ${word}, or nothing, and press Enter.`);
		}
	}

	async function choose(question: string, options: string[]): Promise<number> {
		say(question);
		steps(options);
		for (;;) {
			const answer = (await ask("Type the number:")).trim();
			const index = Number(answer) - 1;
			if (/^\d$/.test(answer) && options[index]) return index;
			warn(`Please type a number from 1 to ${options.length}.`);
		}
	}

	/** Shows the address first, because a browser may not open everywhere. */
	async function openPage(address: string, what: string) {
		say();
		say(`${what}:`);
		show(address);
		await pause("Press Enter to open it in your browser.");
		machine.open(address);
	}

	async function explain({
		text,
		steps: todo = [],
		lines,
		commands = [],
		page,
	}: Problem) {
		warn(text);
		if (todo.length) steps(todo);
		if (lines) show(lines);
		if (commands.length) {
			say("Run this in another window:");
			show(commands.join("\n"));
		}
		if (page) await openPage(page, "This is the page");
	}

	/** Looks again after each problem, until there is none left. */
	async function untilFixed(check: () => Promise<Problem | undefined>) {
		for (;;) {
			const problem = await check();
			if (!problem) return;
			await explain(problem);
			await pause("Press Enter when that is done, and I'll look again.");
		}
	}

	return {
		...terminal,
		machine,
		pause,
		confirm,
		approve,
		choose,
		orType,
		openPage,
		explain,
		untilFixed,
		stop(text: string): never {
			throw new Stopped(text);
		},
	};
}
export type Walk = ReturnType<typeof createWalk>;
