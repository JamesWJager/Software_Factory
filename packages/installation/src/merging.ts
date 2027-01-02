import { parse } from "yaml";
import { z } from "zod";
import type { ProjectConfig } from "../../config/src/index.js";
import {
	mergeCheck,
	printable,
	rulesetName,
} from "../../contracts/src/index.js";
import { discoverRepository } from "../../discovery/src/index.js";
import { workflowPath } from "../../distribution/src/index.js";
import {
	coversMerging,
	mergingLevel,
	problemWith,
} from "../../policy/src/index.js";
import { switchFor } from "../../switches/src/index.js";
import { readProjectFile } from "./files.js";
import type { CurrentResources } from "./resources.js";

/** What a merge by the factory would need, in words for the owner. */
export type MergingPreview = {
	/** Until the factory can merge, all of this is only a preview. */
	mergesNow: false;
	targetBranch: string;
	access: string;
	branchRule: string;
	switch: string;
	/** Workflows that look like a deployment and can run after a merge. */
	deployments: string[];
	/** Workflows that nobody could read, so they may be one too. */
	unreadable: string[];
};

/**
 * The branch that a clone took for the default one, without starting Git.
 * Nothing in a worktree or submodule, which keep that somewhere else.
 */
function clonedDefault(root: string) {
	try {
		const head = readProjectFile(root, ".git/refs/remotes/origin/HEAD") ?? "";
		return /^ref: refs\/remotes\/origin\/(\S+)$/m.exec(head)?.[1];
	} catch {
		return undefined;
	}
}

const names = z
	.union([z.string(), z.array(z.string())])
	.transform((found) => [found].flat())
	.optional();
const filterSchema = z
	.object({
		branches: names,
		"branches-ignore": names,
		tags: names,
		types: names,
	})
	.nullish();
const workflowSchema = z.object({
	on: z.union([
		z.string().transform((event) => ({ [event]: null })),
		z
			.array(z.string())
			.transform((events) => Object.fromEntries(events.map((e) => [e, null]))),
		z.record(z.string(), z.unknown()),
	]),
	jobs: z.record(z.string(), z.object({ environment: z.unknown() }).loose()),
});
/** This matches too much on purpose. A needless warning is better than a miss. */
const deploying =
	/\b(deploy\w*|rollout|releases?|kubectl|helm|terraform|vercel|netlify|flyctl|wrangler|heroku|firebase)\b|\b(npm|pnpm|yarn|cargo) publish|docker push/i;

/** Whether a workflow starts after a merge into the branch, as far as it says. */
function followsMerge(on: Record<string, unknown>, branch: string | undefined) {
	return Object.entries(on).some(([event, details]) => {
		const filter = filterSchema.parse(details) ?? {};
		const { branches, "branches-ignore": ignored, tags, types } = filter;
		const isMatch = (name: string) =>
			branch === undefined || name === branch || /[*?[+!]/.test(name);
		const fitsBranch = branches
			? branches.some(isMatch)
			: !ignored?.some((name) => name === branch);
		switch (event) {
			case "push":
				return fitsBranch && (!tags || Boolean(branches ?? ignored));
			// Many deploy once the checks have passed, or when one is closed.
			case "workflow_run":
				return fitsBranch;
			case "pull_request":
			case "pull_request_target":
				return fitsBranch && types?.includes("closed") === true;
			default:
				return false;
		}
	});
}

/** The project's workflows that look like a deployment and follow a merge. */
function findDeployments(root: string, branch: string | undefined) {
	const deployments: string[] = [];
	const unreadable: string[] = [];
	for (const path of discoverRepository(root).ciWorkflows) {
		if (!path.startsWith(".github/") || path === workflowPath) continue;
		try {
			const workflow: unknown = parse(readProjectFile(root, path) ?? "");
			const { on, jobs } = workflowSchema.parse(workflow);
			const isOne =
				Object.values(jobs).some((job) => job.environment !== undefined) ||
				deploying.test(`${path} ${JSON.stringify(workflow)}`);
			if (isOne && followsMerge(on, branch)) deployments.push(path);
		} catch {
			unreadable.push(path);
		}
	}
	return { deployments, unreadable };
}

function ruleState(
	ruleset: CurrentResources["ruleset"],
	config: ProjectConfig,
) {
	if (ruleset === "missing") return "It is missing";
	if (ruleset === "not-offered")
		return "GitHub does not offer rulesets here, or your token cannot see them";
	return problemWith(ruleset, config)
		? "It does not fit your settings yet"
		: ruleset.isActive
			? "It is on and fits"
			: "It is turned off";
}

/**
 * Names everything that automatic merging depends on, before an owner relies on
 * it. Nothing below the autonomy level that covers merges.
 */
export function previewMerging(input: {
	config: ProjectConfig;
	projectRoot: string;
	/** Omit when GitHub was not consulted. */
	current?: CurrentResources | undefined;
	/** Whoever knows its name for sure can say so. */
	targetBranch?: string;
}): MergingPreview | undefined {
	const { config, projectRoot, current, targetBranch } = input;
	if (!coversMerging(config)) return undefined;
	const branch =
		targetBranch ?? current?.defaultBranch ?? clonedDefault(projectRoot);
	const appId = config.identities.review?.appId;
	const app = `the review App${appId === undefined ? "" : ` ${appId}`}`;
	return {
		mergesNow: false,
		targetBranch: branch ?? "the default branch",
		access:
			"The engineering App would merge with its write access to Contents, which it already has",
		branchRule: [
			`The ruleset "${rulesetName}" has to be on and require "${mergeCheck}" from ${app}`,
			...(current ? [ruleState(current.ruleset, config)] : []),
		].join(". "),
		switch: `${switchFor("merge").name} has to be true, or not exist. Any other value stops automatic merges`,
		...findDeployments(projectRoot, branch),
	};
}

export function renderMerging(preview: MergingPreview) {
	const { access, branchRule, deployments, unreadable } = preview;
	const branch = printable(preview.targetBranch);
	const listed = (paths: string[]) => paths.map(printable).join(", ");
	const warnings = [
		...(deployments.length
			? [
					`A merge into ${branch} can start one, because these workflows look like a deployment and run afterwards: ${listed(deployments)}. With automatic merging, that would happen without a person in between`,
				]
			: []),
		...(unreadable.length
			? [
					`Look yourself at these workflows, which could not be read: ${listed(unreadable)}`,
				]
			: []),
	];
	return [
		`Automatic merging (autonomy level ${mergingLevel})`,
		"  The factory shows in which order it would merge its pull requests, and why each one waits. It merges nothing yet, so a person still merges. For a merge of its own, it will need all of this:",
		`  Target branch: ${branch}`,
		`  Access: ${access}`,
		`  Branch rule: ${branchRule}`,
		`  Switch: ${preview.switch}`,
		`  Deployments: ${
			warnings.length
				? warnings.join(". ")
				: "No workflow here looks like one that a merge starts. A service outside GitHub that deploys by itself does so after automatic merges too"
		}`,
	].join("\n");
}
