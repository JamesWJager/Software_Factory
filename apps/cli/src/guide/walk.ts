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

/**
 * Looks at an answer that came early, where the guide only waits for Enter.
 * "taken" goes on with it, "again" has said what is wrong, "other" is no such answer.
 */
export type Early = (answer: string) => "taken" | "again" | "other";

/** Ways to walk with a person, built on what a terminal and a computer can do. */
export function createWalk(terminal: Terminal, machine: Machine) {
	const { say, warn, show, steps } = terminal;
	const isYes = (answer: string) => /^y(es)?$/i.test(answer.trim());
	const isNo = (answer: string) => /^no?$/i.test(answer.trim());

	/** Reads one line. A Claude key never goes further, because this shows it. */
	async function ask(question: string): Promise<string> {
		for (;;) {
			const answer = await terminal.ask(question);
			if (!/sk-ant-/i.test(answer)) return answer;
			warn(
				"That looks like a Claude key, and it is on your screen now. I did not use or save it. The step for your Claude key asks for it without showing it. If somebody else can see this window, delete that key and make a new one.",
			);
		}
	}

	/** Waits for Enter. Returns whether `early` took something else instead. */
	async function pause(text: string, early?: Early): Promise<boolean> {
		for (;;) {
			const answer = await ask(text);
			if (!answer.trim()) return false;
			const found = early?.(answer) ?? "other";
			if (found === "taken") return true;
			if (found === "other")
				warn(
					"I did not use what you typed. Please press only Enter here, or Ctrl+C to stop.",
				);
		}
	}

	/** Asks until the answer is clear, so a slip never counts as a yes. */
	async function confirm(question: string): Promise<boolean> {
		for (;;) {
			const answer = await ask(`${question} (yes or no)`);
			if (isYes(answer)) return true;
			if (isNo(answer)) return false;
			warn("Please type yes or no.");
		}
	}

	/**
	 * For a yes that spends money, merges or changes who can merge. Somebody may have typed
	 * while the guide was busy, and that must not answer a question they never saw.
	 */
	async function decide(question: string): Promise<boolean> {
		await terminal.dropTyped();
		return confirm(question);
	}

	/** The one approval of something exact. `details` shows all of it. */
	async function approve(question: string, details: () => string) {
		await terminal.dropTyped();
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
	 * either, so it asks again. Returns whether the word was typed, or `early`
	 * took what came instead.
	 */
	async function orType(
		question: string,
		word: string,
		early?: Early,
	): Promise<boolean> {
		for (;;) {
			const answer = (await ask(question)).trim();
			if (!answer) return false;
			if (answer.toLowerCase() === word) return true;
			const found = early?.(answer) ?? "other";
			if (found === "taken") return true;
			if (found === "again") continue;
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

	/**
	 * Shows the address first, because a browser may not open everywhere. Returns
	 * whether `early` took an answer, and the page was not needed any more.
	 */
	async function openPage(address: string, what: string, early?: Early) {
		say();
		say(`${what}:`);
		show(address);
		if (await pause("Press Enter to open it in your browser.", early))
			return true;
		machine.open(address);
		return false;
	}

	async function explain(
		{ text, steps: todo = [], lines, commands = [], page }: Problem,
		early?: Early,
	) {
		warn(text);
		if (todo.length) steps(todo);
		if (lines) show(lines);
		if (commands.length) {
			say("Run this in another window:");
			show(commands.join("\n"));
		}
		return page ? openPage(page, "This is the page", early) : false;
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
		ask,
		pause,
		confirm,
		decide,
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
