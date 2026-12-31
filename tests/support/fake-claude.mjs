#!/usr/bin/env node
// Stands in for the `claude` command. It answers with the messages the real one
// prints for `--output-format stream-json`, and records how it was called.
import { spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const { scenario, record } = JSON.parse(
	readFileSync(join(process.env.HOME, "../fake-claude.json"), "utf8"),
);
const args = process.argv.slice(2);
const fileOf = (name) => args[args.indexOf(name) + 1];
writeFileSync(
	record,
	JSON.stringify({
		args,
		environment: process.env,
		cwd: process.cwd(),
		prompt: readFileSync(0, "utf8"),
		instructions: readFileSync(fileOf("--append-system-prompt-file"), "utf8"),
	}),
);
const print = (message) =>
	process.stdout.write(
		typeof message === "string" ? message : `${JSON.stringify(message)}\n`,
	);
for (const step of scenario) {
	if (step.print !== undefined) print(step.print);
	if (step.write) writeFileSync(step.write, step.content);
	if (step.complain) process.stderr.write(step.complain);
	if (step.child) {
		// A server the agent started and forgot.
		const child = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], {
			stdio: ["ignore", step.holdsOutput ? "inherit" : "ignore", "ignore"],
			detached: step.detached === true,
		});
		writeFileSync(step.child, String(child.pid));
	}
	if (step.hang) {
		process.on("SIGTERM", () => {});
		await new Promise(() => setInterval(() => {}, 1000));
	}
	if (step.exit !== undefined) process.exit(step.exit);
}
process.exit(0);
