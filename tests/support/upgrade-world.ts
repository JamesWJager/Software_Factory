import { execFileSync } from "node:child_process";
import {
	cpSync,
	mkdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import {
	configPath,
	lockPath,
	manifestPath,
} from "../../packages/installation/src/index.js";
import { recordOf } from "../../packages/installation/src/manifest.js";

export const workflowPath = ".github/workflows/software-factory.yml";
const fixtures = "tests/fixtures/v0.1.0";

export function write(root: string, path: string, text: string) {
	mkdirSync(dirname(join(root, path)), { recursive: true });
	writeFileSync(join(root, path), text);
}
export const read = (root: string, path: string) =>
	readFileSync(join(root, path), "utf8");

const git = (cwd: string, ...args: string[]) =>
	execFileSync(
		"git",
		[
			...["-c", "user.name=x", "-c", "user.email=x@localhost"],
			...["-c", "maintenance.auto=false"],
			...args,
		],
		{ cwd, encoding: "utf8" },
	).trim();

const schemaPath = "schemas/project-config.schema.json";
const switchesPath = "packages/switches/src/index.ts";
const authPath = "adapters/github/src/auth.ts";

/**
 * A copy of the factory whose history has two versions. The latest one is the
 * code under test. The earlier one lacks what v0.1.0 did not have yet.
 */
export function twoVersions(root: string) {
	mkdirSync(root, { recursive: true });
	git(root, "init", "-q", "-b", "main");
	const commit = (message: string) => {
		git(root, "add", "-A");
		git(root, "commit", "-qm", message);
		return git(root, "rev-parse", "HEAD");
	};
	for (const path of [
		...[".agents", "agents", "skills", "teams", "vendor", "templates"],
		...["compatibility.json", schemaPath, switchesPath, authPath],
	])
		cpSync(path, join(root, path), { recursive: true });
	write(root, ".gitignore", "dist/\n");

	const schema = JSON.parse(read(root, schemaPath));
	const { budgets } = schema.properties;
	delete schema.properties.showCosts;
	delete budgets.properties.maxWeeklyAiCost;
	delete budgets.properties.weekStartsOn;
	delete schema.properties.pullRequests.properties.mergeInto;
	write(root, schemaPath, JSON.stringify(schema));
	rmSync(join(root, switchesPath));
	write(
		root,
		authPath,
		read(root, authPath).replace(
			/"read-switches": \{[^}]*\{[^}]*\},\s*\},/,
			"",
		),
	);
	const earlier = commit("Earlier");

	for (const path of [schemaPath, switchesPath, authPath])
		cpSync(path, join(root, path));
	const latest = commit("Latest");
	// As a clone of GitHub's repository would have it.
	git(root, "update-ref", "refs/remotes/origin/main", latest);
	return {
		root,
		earlier,
		latest,
		git: (...args: string[]) => git(root, ...args),
	};
}

/** A project as v0.1.0 left it, with this commit as its factory. */
export function earlierProject(root: string, revision: string) {
	const record = JSON.parse(read(fixtures, "installation.json"));
	const files = {
		[configPath]: "config.yml",
		[lockPath]: "factory.lock",
		[workflowPath]: "software-factory.yml",
	};
	for (const [path, name] of Object.entries(files)) {
		// Whoever made the fixture pinned a commit that nobody has.
		const text = read(fixtures, name).replaceAll("f".repeat(40), revision);
		write(root, path, text);
		Object.assign(record.files[path], recordOf(path, text));
	}
	write(root, manifestPath, JSON.stringify(record));
	git(root, "init", "-q");
	return root;
}
