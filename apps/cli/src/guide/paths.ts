import { join } from "node:path";
import type { Machine } from "./machine.js";

/** Undoes what a terminal adds when somebody drags a file into it. */
export function cleanPath(
	typed: string,
	{ platform, home }: Pick<Machine, "platform" | "home">,
) {
	// PowerShell puts a sign for running it in front.
	const text = typed.trim().replace(/^& (?=['"])/, "");
	const quoted = /^(['"])(.*)\1$/.exec(text)?.[2];
	const path =
		quoted ?? (platform === "win32" ? text : text.replace(/\\(.)/g, "$1"));
	return /^~[/\\]/.test(path) ? join(home, path.slice(2)) : path;
}
