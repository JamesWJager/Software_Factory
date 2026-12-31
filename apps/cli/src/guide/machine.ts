import { spawn } from "node:child_process";
import { homedir, release } from "node:os";
import {
	type CredentialCheck,
	checkCredential,
} from "../../../../adapters/claude-code/src/credential.js";
import type { Transport } from "../../../../adapters/github/src/http.js";
import { fetchTransport } from "../../../../adapters/github/src/http.js";
import type { Secret } from "../../../../packages/secrets/src/index.js";

export type Output = {
	/** Nothing when the program is not installed. */
	code: number | undefined;
	stdout: string;
	stderr: string;
};

/** What the guide needs from the computer it runs on. */
export type Machine = {
	platform: NodeJS.Platform;
	home: string;
	nodeVersion: string;
	/** Runs a program. Whatever goes to `input` appears in no list of processes. */
	run(
		command: "git" | "gh",
		args: string[],
		options?: { cwd?: string; input?: string },
	): Promise<Output>;
	/** Shows a page in the browser. It may fail, so the address is shown too. */
	open(address: string): void;
	github: Transport;
	checkCredential(credential: Secret): Promise<CredentialCheck>;
	wait(milliseconds: number): Promise<void>;
	now(): Date;
};

/** The program that opens a page, without a shell that could read the address. */
export function opener(
	platform: NodeJS.Platform,
	isWindowsSubsystem: boolean,
	address: string,
): [string, string[]] {
	if (platform === "win32")
		return ["rundll32", ["url.dll,FileProtocolHandler", address]];
	if (platform === "darwin") return ["open", [address]];
	return [isWindowsSubsystem ? "explorer.exe" : "xdg-open", [address]];
}

export const machine: Machine = {
	platform: process.platform,
	home: homedir(),
	nodeVersion: process.versions.node,
	run: (command, args, { cwd, input = "" } = {}) =>
		new Promise((resolve, reject) => {
			const child = spawn(command, args, {
				cwd,
				// Git and SSH ask for a password on the terminal itself, if they must.
				// On Windows, that works only while the program shares this window.
				stdio: ["pipe", "pipe", "pipe"],
				env: {
					...process.env,
					LC_ALL: "C",
					// A token from these would take the place of the person's sign-in.
					...(command === "gh" && {
						GH_PROMPT_DISABLED: "1",
						GH_TOKEN: undefined,
						GITHUB_TOKEN: undefined,
					}),
				},
			});
			let stdout = "";
			let stderr = "";
			child.stdout.setEncoding("utf8").on("data", (text) => {
				stdout += text;
			});
			child.stderr.setEncoding("utf8").on("data", (text) => {
				stderr += text;
			});
			// It may end without reading everything. Its exit tells why.
			child.stdin.on("error", () => {}).end(input);
			child.on("error", (error: NodeJS.ErrnoException) =>
				error.code === "ENOENT"
					? resolve({ code: undefined, stdout, stderr })
					: reject(error),
			);
			child.on("close", (code) => resolve({ code: code ?? 1, stdout, stderr }));
		}),
	open(address) {
		const [command, args] = opener(
			process.platform,
			/microsoft/i.test(release()),
			address,
		);
		const child = spawn(command, args, { stdio: "ignore", detached: true });
		child.on("error", () => {});
		child.unref();
	},
	github: fetchTransport,
	checkCredential: (credential) => checkCredential(credential),
	wait: (milliseconds) =>
		new Promise((resolve) => setTimeout(resolve, milliseconds)),
	now: () => new Date(),
};
