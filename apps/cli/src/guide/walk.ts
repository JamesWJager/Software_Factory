import type { Machine } from "./machine.js";
import { type Option, Stopped, type Terminal } from "./terminal.js";

/** What only the person can do, and everything they need for it. */
export type Task = {
	/** Where they do it. The page or the commands tell it otherwise. */
	place?: string;
	/** What to do there, in order. */
	steps?: string[];
	/** Lines a file has to hold. */
	lines?: string;
	/** Commands to run, in another window. */
	commands?: string[];
	page?: string;
};
export type Problem = Task & { text: string };

/** An option, and what the guide calls it. */
export type Way<T> = Option & { does: T };

const placeOf = ({ place, page, commands }: Task) =>
	place ??
	(commands
		? "in another terminal window"
		: page?.startsWith("https://github.com/")
			? "on GitHub's website"
			: page
				? "in your browser"
				: "in your project's folder");

/** Ways to walk with a person, built on what a terminal and a computer can do. */
export function createWalk(terminal: Terminal, machine: Machine) {
	const { say, warn, show, todo } = terminal;

	/** Reads one line. A Claude key never goes further, because this shows it. */
	async function ask(question: string, hint?: string): Promise<string> {
		for (;;) {
			const answer = await terminal.ask(question, hint);
			if (!/sk-ant-/i.test(answer)) return answer;
			warn(
				"That looks like a Claude key, and it is on your screen now. I did not use or save it. The step for your Claude key asks for it without showing it. If somebody else can see this window, delete that key and make a new one.",
			);
		}
	}

	/** Lets the person pick one of these. Enter alone takes `start`. */
	async function choose<const T>(
		question: string,
		ways: Way<T>[],
		start?: NoInfer<T>,
	): Promise<T> {
		const index = ways.findIndex(({ does }) => does === start);
		const answer = await terminal.choose({
			question,
			options: ways.map(({ label, about }) => ({
				label,
				...(about && { about }),
			})),
			start: Math.max(index, 0),
		});
		const way = ways[answer];
		if (!way) throw Error(`No option ${answer}`);
		return way.does;
	}

	/**
	 * Asks for a yes, and says what follows from each answer. Enter alone means
	 * no, so that a slip never counts as a yes.
	 */
	const confirm = (
		question: string,
		{ yes, no }: { yes: string; no: string },
	) =>
		choose<boolean>(
			question,
			[
				{ label: `Yes, ${yes}`, does: true },
				{ label: `No, ${no}`, does: false },
			],
			false,
		);

	/** The one approval of something exact. `details` shows all of it. */
	async function approve(
		question: string,
		{ yes, no, details }: { yes: string; no: string; details: () => string },
	) {
		for (;;) {
			const answer = await choose(
				question,
				[
					{ label: `Yes, ${yes}`, does: "yes" },
					{
						label: "Show me every detail first",
						about: "Nothing happens yet. I ask again afterwards.",
						does: "show",
					},
					{ label: `No, ${no}`, does: "no" },
				],
				"show",
			);
			if (answer !== "show") return answer === "yes";
			say();
			show(details());
		}
	}

	/** Shows what the person has to do, without waiting for it. */
	function explain(task: Task) {
		const { lines, commands, page } = task;
		const steps = task.steps ?? [
			...(commands ? ["Run what is below."] : []),
			...(lines ? ["Write what is below into the file."] : []),
		];
		if (steps.length) todo({ place: placeOf(task), steps });
		for (const text of [lines, commands?.join("\n")]) if (text) show(text);
		if (!page) return;
		say("The page for it:");
		show(page);
	}

	/**
	 * Hands something over to the person and waits until they come back. It shows
	 * the address, because a browser may not open everywhere. `done` says what
	 * they have done then, and `others` what else they can pick here.
	 */
	async function handOver<T extends string = never>(
		task: Task,
		{
			done = {
				label: "I have done it. Look again",
				about: "I check it, and go on if everything fits.",
			},
			others = [],
		}: { done?: Option; others?: Way<T>[] } = {},
	): Promise<"done" | NoInfer<T>> {
		explain(task);
		const { page } = task;
		const finish = { ...done, does: "done" as const };
		let isOpen = false;
		for (;;) {
			const open = {
				label: isOpen ? "Open the page again" : "Open the page in my browser",
				about: "I only open it. What is in the box is for you to do there.",
				does: "open" as const,
			};
			const answer = await choose<"open" | "done" | T>(
				isOpen
					? "The page is open. Do your part there, then come back here."
					: page
						? "Do your part on that page, then come back here."
						: "Do your part first, then come back here.",
				!page
					? [finish, ...others]
					: isOpen
						? [finish, open, ...others]
						: [open, finish, ...others],
			);
			if (answer !== "open") return answer;
			if (page) machine.open(page);
			isOpen = true;
		}
	}

	/** Waits for the person where nothing but time helps. */
	const pause = (question: string, label: string) =>
		choose(question, [{ label, does: undefined }]);

	/** Looks again after each problem, until there is none left. */
	async function untilFixed(check: () => Promise<Problem | undefined>) {
		let before: string | undefined;
		for (;;) {
			const problem = await check();
			if (!problem) return;
			if (problem.text === before)
				say(
					"I looked again, and it is still the same. Sometimes that takes a moment to arrive.",
				);
			before = problem.text;
			warn(problem.text);
			await handOver(problem);
		}
	}

	return {
		...terminal,
		machine,
		ask,
		pause,
		confirm,
		approve,
		choose,
		explain,
		handOver,
		untilFixed,
		stop(text: string): never {
			throw new Stopped(text);
		},
	};
}
export type Walk = ReturnType<typeof createWalk>;
