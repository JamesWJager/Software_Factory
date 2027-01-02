import { parse } from "yaml";
import { z } from "zod";
import type { ProjectConfig } from "../../config/src/index.js";
import { mergeCheck, printable } from "../../contracts/src/index.js";
import { discoverRepository } from "../../discovery/src/index.js";
import { workflowPath } from "../../distribution/src/index.js";
import { coversMerging, problemWith } from "../../policy/src/index.js";
import { switchFor } from "../../switches/src/index.js";
import { readProjectFile } from "./files.js";
import { type CurrentResources, rulesetName } from "./resources.js";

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
};

/** The branch that a clone took for the default one, without starting Git. */
const clonedDefault = (root: string) =>
	/^ref: refs\/remotes\/origin\/(\S+)$/m.exec(
		readProjectFile(root, ".git/refs/remotes/origin/HEAD") ?? "",
	)?.[1];

const filter = z
	.object({
		branches: z.union([z.string(), z.array(z.string())]).optional(),
		tags: z.unknown().optional(),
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

/** Whether an event of this kind can come from a merge into the branch. */
function followsMerge(event: unknown, branch: string | undefined) {
	const { data } = filter.safeParse(event);
	if (!data) return true;
	const { branches, tags } = data;
	if (branches === undefined) return tags === undefined;
	return (
		branch === undefined ||
		[branches].flat().some((name) => name === branch || /[*?[+!]/.test(name))
	);
}

/**
 * The project's workflows that look like a deployment and run after a push to
 * the branch, or after another workflow, as many do once the checks have passed.
 */
function deploymentsAfter(root: string, branch: string | undefined) {
	return discoverRepository(root).ciWorkflows.filter((path) => {
		if (!path.startsWith(".github/") || path === workflowPath) return false;
		try {
			const text = readProjectFile(root, path) ?? "";
			const { on, jobs } = workflowSchema.parse(parse(text));
			return (
				["push", "workflow_run"].some(
					(event) => event in on && followsMerge(on[event], branch),
				) &&
				(Object.values(jobs).some((job) => job.environment !== undefined) ||
					deploying.test(`${path} ${JSON.stringify(parse(text))}`))
			);
		} catch {
			return false;
		}
	});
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
		deployments: deploymentsAfter(projectRoot, branch),
	};
}

export function renderMerging(preview: MergingPreview) {
	const { targetBranch, access, branchRule, deployments } = preview;
	return [
		"Automatic merging (autonomy level 4)",
		"  The factory shows in which order it would merge its pull requests, and why each one waits. It merges nothing yet, so a person still merges. For a merge of its own, it will need all of this:",
		`  Target branch: ${printable(targetBranch)}`,
		`  Access: ${access}`,
		`  Branch rule: ${branchRule}`,
		`  Switch: ${preview.switch}`,
		`  Deployments: ${
			deployments.length
				? `A merge into ${printable(targetBranch)} can start one, because these workflows look like a deployment and run afterwards: ${deployments.map(printable).join(", ")}. With automatic merging, that would happen without a person in between`
				: "No workflow here looks like one that a merge starts. A service outside GitHub that deploys by itself does so after automatic merges too"
		}`,
	].join("\n");
}
