import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { setTimeout as wait } from "node:timers/promises";

/**
 * Stops every process that inherited this mark. A process can leave its group,
 * but not the variables it was started with. Works on Linux, where jobs run.
 */
function killMarked(mark: string) {
	let entries: string[];
	try {
		entries = readdirSync("/proc").filter((name) => /^\d+$/.test(name));
	} catch {
		return;
	}
	for (const pid of entries)
		try {
			if (readFileSync(`/proc/${pid}/environ`, "utf8").includes(mark))
				process.kill(Number(pid), "SIGKILL");
		} catch {
			// It ended meanwhile, or belongs to somebody else.
		}
}

/**
 * Runs a command line by line. However it ends, everything it started ends with
 * it, including what the command left running in the background. Answers
 * with the end of what it wrote to its error output.
 */
export async function runLines(options: {
	command: string;
	args: string[];
	cwd: string;
	environment: Record<string, string>;
	input: string;
	signal: AbortSignal;
	/** Answers false to stop the command. */
	onLine: (line: string) => boolean;
}): Promise<{ errors: string }> {
	const { command, args, cwd, environment, input, signal, onLine } = options;
	const mark = `FACTORY_PROCESSES=${randomUUID()}`;
	const child = spawn(command, args, {
		cwd,
		env: { ...environment, FACTORY_PROCESSES: mark.split("=")[1] },
		detached: true,
		stdio: ["pipe", "pipe", "pipe"],
	});
	const kill = () => {
		if (child.pid === undefined) return;
		killMarked(mark);
		try {
			// A negative number means the group. It gets no chance to linger.
			process.kill(-child.pid, "SIGKILL");
		} catch {
			// Nothing of it is left.
		}
	};
	signal.addEventListener("abort", kill);
	try {
		const ended = new Promise<void>((resolve, reject) => {
			child.on("error", reject);
			child.on("exit", () => resolve());
		});
		// A command that stops early closes its input. Its result tells why.
		child.stdin.on("error", () => {});
		child.stdin.end(input);
		const lines = createInterface({ input: child.stdout });
		const read = new Promise<void>((resolve) => {
			lines.on("line", (line) => {
				if (!onLine(line)) kill();
			});
			lines.on("close", resolve);
		});
		let errors = "";
		child.stderr.on("data", (part) => {
			errors = `${errors}${part}`.slice(-2_000);
		});
		await ended;
		// Whatever it left behind would keep the output open.
		kill();
		await Promise.race([read, wait(2_000)]);
		lines.close();
		if (signal.aborted) throw Error("The run was stopped");
		return { errors: errors.trim() };
	} finally {
		signal.removeEventListener("abort", kill);
		kill();
	}
}
