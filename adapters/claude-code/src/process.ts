import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

/**
 * Runs a command in a process group of its own, line by line. However it ends,
 * the whole group ends with it, including what the command left running. Answers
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
	const child = spawn(command, args, {
		cwd,
		env: environment,
		detached: true,
		stdio: ["pipe", "pipe", "pipe"],
	});
	const kill = () => {
		if (child.pid === undefined) return;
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
		await read;
		if (signal.aborted) throw Error("The run was stopped");
		return { errors: errors.trim() };
	} finally {
		signal.removeEventListener("abort", kill);
		kill();
	}
}
