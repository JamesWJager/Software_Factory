import { existsSync } from "node:fs";
import { join } from "node:path";
import { loadProjectConfig } from "../../config/src/index.js";
import { printable } from "../../contracts/src/index.js";
import { resolveProjectTeam } from "../../registry/src/index.js";
import { readProjectFile } from "./files.js";
import {
	configPath,
	isAsWritten,
	lockPath,
	manifestPath,
	readManifest,
} from "./manifest.js";
import { planInstallation, projectLockSchema } from "./plan.js";
import { assessWorkflow } from "./workflow.js";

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
		if (readProjectFile(projectRoot, manifestPath) === undefined)
			throw Error("Not installed. Run setup.");
		const files = [...readManifest(projectRoot).values()];
		if (files.some((file) => file.pending))
			throw Error("Setup was interrupted. Run setup again to finish it.");
		report("installation", "ok", "Recorded and complete");
		return true;
	});

	if (!recorded) report("lockfile", "skipped", "Needs a complete installation");
	else
		attempt("lockfile", () => {
			const lock = readProjectFile(projectRoot, lockPath);
			const plan =
				config && team
					? planInstallation({ ...input, choices: config })
					: undefined;
			if (
				lock === undefined ||
				!isAsWritten(readManifest(projectRoot).get(lockPath), lock)
			)
				throw Error(
					`${lockPath} was edited or deleted. Delete it if it is still there, then run setup again.`,
				);
			if (plan?.files.some((file) => file.action === "update"))
				report(
					"lockfile",
					"warning",
					`${lockPath} pins other revisions than this factory. Run setup to update it.`,
				);
			else report("lockfile", "ok", "Unchanged since the factory wrote it");
		});

	if (recorded)
		attempt("workflow", () => {
			const lock = projectLockSchema.safeParse(
				JSON.parse(readProjectFile(projectRoot, lockPath) ?? "null"),
			);
			if (!lock.success) throw Error(`Needs a valid ${lockPath}`);
			const { factory } = lock.data;
			if (factory !== input.factoryRevision)
				return report(
					"workflow",
					"warning",
					"Belongs to another factory revision. Run setup to update it.",
				);
			const problem = assessWorkflow(
				factoryRoot,
				projectRoot,
				loadProjectConfig(join(projectRoot, configPath)),
				factory,
			);
			if (problem) throw Error(problem);
			report("workflow", "ok", "What setup wrote, apart from your time limits");
		});
	else report("workflow", "skipped", "Needs a complete installation");

	if (existsSync(join(projectRoot, ".git")))
		report("git", "ok", "This is a Git repository");
	else report("git", "warning", "Not a Git repository. The factory needs one.");
	report("github", "skipped", "Not checked: no GitHub access was supplied");
	report("provider", "skipped", "Not checked: no provider call was authorized");
	return results;
}
