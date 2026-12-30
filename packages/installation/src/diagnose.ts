import { existsSync } from "node:fs";
import { join } from "node:path";
import { loadProjectConfig } from "../../config/src/index.js";
import { resolveProjectTeam } from "../../registry/src/index.js";
import { readProjectFile } from "./files.js";
import { planInstallation, printable } from "./plan.js";
import {
	configPath,
	isAsWritten,
	lockPath,
	readRecord,
	recordPath,
} from "./record.js";

export type Diagnostic = {
	check: string;
	status: "ok" | "warning" | "failed" | "skipped";
	detail: string;
};

/** Checks an installation without changing it. One failure hides no others. */
export function diagnose(input: {
	factoryRoot: string;
	factoryRevision: string;
	projectRoot: string;
}): Diagnostic[] {
	const { factoryRoot, projectRoot } = input;
	const results: Diagnostic[] = [];
	const report = (
		check: string,
		status: Diagnostic["status"],
		detail: string,
	) => results.push({ check, status, detail: printable(detail) });
	/** Runs a check whose errors are findings rather than crashes. */
	function attempt<T>(check: string, run: () => T): T | undefined {
		try {
			return run();
		} catch (error) {
			report(
				check,
				"failed",
				error instanceof Error ? error.message : String(error),
			);
			return undefined;
		}
	}

	const config = attempt("configuration", () => {
		const loaded = loadProjectConfig(join(projectRoot, configPath));
		report("configuration", "ok", `${configPath} is valid`);
		return loaded;
	});

	const team =
		config &&
		attempt("team", () => {
			const { agents } = resolveProjectTeam(factoryRoot, projectRoot, config);
			report("team", "ok", `${agents.length} specialists resolve`);
			return true;
		});
	if (!config) report("team", "skipped", "Needs a valid configuration");

	const recorded = attempt("installation", () => {
		if (readProjectFile(projectRoot, recordPath) === undefined)
			throw Error("Not installed. Run setup.");
		const files = [...readRecord(projectRoot).values()];
		if (files.some((file) => file.pending))
			throw Error("Setup was interrupted. Run setup again to finish it.");
		report("installation", "ok", "Recorded and complete");
		return true;
	});

	if (!recorded) report("files", "skipped", "Needs a complete installation");
	else
		attempt("files", () => {
			const lock = readProjectFile(projectRoot, lockPath);
			const plan =
				config && team
					? planInstallation({ ...input, choices: config })
					: undefined;
			// Owners may edit the configuration and conventions, but not the lock.
			if (!isAsWritten(readRecord(projectRoot).get(lockPath), lock))
				report(
					"files",
					"warning",
					`${lockPath} was edited or deleted. Restore it, or remove the installation and set it up again.`,
				);
			else if (plan?.files.some((file) => file.action === "update"))
				report(
					"files",
					"warning",
					`${lockPath} pins other revisions than this factory. Run setup to update it.`,
				);
			else
				report("files", "ok", "Installed files are as the factory wrote them");
		});

	if (existsSync(join(projectRoot, ".git")))
		report("git", "ok", "This is a Git repository");
	else report("git", "warning", "Not a Git repository. The factory needs one.");
	report("github", "skipped", "Not checked: no GitHub access was supplied");
	report("provider", "skipped", "Not checked: no provider call was authorized");
	return results;
}
