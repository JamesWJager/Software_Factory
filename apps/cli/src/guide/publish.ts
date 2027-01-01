import { existsSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { manifestPath } from "../../../../packages/installation/src/index.js";
import {
	changedFiles,
	checkFolder,
	currentBranch,
	factoryFiles,
	fetchBranch,
	isOnGitHub,
	type Project,
	pages,
	reasonOf,
} from "./project.js";
import {
	explainHeldBack,
	explainLabel,
	isRuleOn,
	takesLabel,
	turnRuleBackOn,
	turnRuleOff,
} from "./settings.js";
import type { Walk } from "./walk.js";

/** Branches of the guide itself, for projects that take only pull requests. */
const ownBranch = /^software-factory-files-([a-f0-9]{12})$/;

/** What became of the pull request for a branch, by GitHub's own account. */
async function pullRequestState({ client }: Project, branch: string) {
	const found = await client.list(
		`/pulls?state=all&head=${client.owner}:${branch}`,
		z.object({ state: z.string(), merged_at: z.string().nullable() }),
	);
	if (found.some(({ merged_at }) => merged_at)) return "merged";
	if (found.some(({ state }) => state === "open")) return "open";
	return found.length ? "closed" : "none";
}
const waiting = {
	open: "The pull request with the factory's files is not merged yet.",
	closed: "Somebody closed the pull request without merging it.",
	none: "There is no pull request for the factory's files yet.",
};

/**
 * Waits for the pull request, then goes back to the default branch. A rule that
 * was turned off for it goes on again, also when nobody merges it.
 */
async function waitForMerge(
	walk: Walk,
	project: Project,
	proposed: string,
	wasRulePaused = false,
) {
	const { git, branch } = project;
	let isMerged = true;
	let isRulePaused = wasRulePaused;
	for (;;) {
		const state = await pullRequestState(project, proposed);
		if (state === "merged") break;
		walk.warn(waiting[state]);
		walk.show(pages(project).compare(branch, proposed));
		if (state === "open" && (await isRuleOn(project))) {
			if (await takesLabel(project)) explainLabel(walk);
			else {
				isRulePaused = true;
				await explainHeldBack(walk, project);
			}
		}
		const answer = await walk.choose("How do you want to go on?", [
			"I merged it. Look again",
			`Forget it, and go back to ${branch}. The files stay on the branch ${proposed}`,
		]);
		if (answer === 1) {
			isMerged = false;
			break;
		}
	}
	await fetchBranch(project);
	// The name says which commit the guide made.
	const latest = await git.read("rev-parse", proposed);
	if (!latest.startsWith(ownBranch.exec(proposed)?.[1] ?? latest))
		walk.warn(
			`The branch ${proposed} has commits that I did not make. They stay on that branch, so look there if you miss something.`,
		);
	const switched = await git.run("switch", "--quiet", branch);
	if (switched.code !== 0)
		throw Error(`Git could not go back to ${branch}: ${reasonOf(switched)}`);
	if (isMerged) {
		await git.read("merge", "--ff-only", "--quiet", `origin/${branch}`);
		walk.done(`The pull request is merged, and your folder has it`);
	}
	if (isRulePaused) await turnRuleBackOn(walk, project);
	return isMerged;
}

/**
 * Goes on where an earlier walk waited for its pull request. The answer is true
 * if that one took the factory out.
 */
export async function finishPullRequest(walk: Walk, project: Project) {
	const current = await currentBranch(project);
	if (!ownBranch.test(current)) return false;
	const wasRemoval = !existsSync(join(project.root, manifestPath));
	const isMerged = await waitForMerge(walk, project, current);
	return isMerged && wasRemoval && !(await isOnGitHub(project));
}

/** Brings a commit to a branch of its own, and asks for a merge on GitHub. */
async function proposePullRequest(
	walk: Walk,
	project: Project,
	commit: string,
	isRulePaused: boolean,
) {
	const { git, branch } = project;
	const proposed = `software-factory-files-${commit.slice(0, 12)}`;
	// First to GitHub, so that nothing here has moved if that fails.
	const pushed = await git.run(
		"push",
		"--quiet",
		"origin",
		`${commit}:refs/heads/${proposed}`,
	);
	if (pushed.code !== 0) {
		walk.warn(`GitHub refused that too. It said: ${reasonOf(pushed)}`);
		return false;
	}
	await git.read("switch", "--quiet", "-C", proposed);
	// Only if it still is that commit, so that no other work is lost.
	await git.read(
		"update-ref",
		`refs/heads/${branch}`,
		`refs/remotes/origin/${branch}`,
		commit,
	);
	const needsLabel = (await isRuleOn(project)) && (await takesLabel(project));
	walk.say(
		`The files are on the branch ${proposed}. On the page, press "Create pull request"${needsLabel ? "" : ", and then merge it"}.`,
	);
	if (needsLabel) explainLabel(walk);
	await walk.openPage(
		pages(project).compare(branch, proposed),
		"Here you can open the pull request",
	);
	await walk.pause("Press Enter once it is merged.");
	if (!(await waitForMerge(walk, project, proposed, isRulePaused)))
		walk.stop("The default branch stays as it was.");
	return true;
}

/** What a person said yes to: files, and commits that hold only such files. */
export class Approval {
	readonly files = new Set<string>();
	readonly commits = new Set<string>();
}

/** What the factory's files here have that GitHub does not. */
async function unpublished(project: Project) {
	const { git, branch } = project;
	const commits = await git.read(
		"log",
		"--format=%H %s",
		`origin/${branch}..HEAD`,
	);
	return {
		files: await changedFiles(project, await factoryFiles(project)),
		commits: commits
			.split("\n")
			.filter(Boolean)
			.map((line) => ({ id: line.slice(0, 40), title: line.slice(41) })),
	};
}

/**
 * Asks about everything that would go to GitHub without having been part of a
 * preview: what an earlier walk left, and what the person changed themselves.
 */
export async function approveTheRest(
	walk: Walk,
	project: Project,
	approval: Approval,
) {
	const left = await unpublished(project);
	const files = left.files.filter((file) => !approval.files.has(file));
	const commits = left.commits.filter(({ id }) => !approval.commits.has(id));
	if (!files.length && !commits.length) return;
	walk.say("These changes to the factory's files are not on GitHub yet:");
	walk.list([...files, ...commits.map(({ title }) => `The commit "${title}"`)]);
	if (
		!(await walk.confirm(
			`Should they go to ${project.branch} together with what I do?`,
		))
	)
		walk.stop("Nothing was pushed.");
	for (const file of files) approval.files.add(file);
	for (const { id } of commits) approval.commits.add(id);
}

/** Commits these files and nothing else, also when some of them are gone. */
async function commit(project: Project, message: string, files: string[]) {
	const { git, root } = project;
	const isHere = (file: string) => existsSync(join(root, file));
	const present = files.filter(isHere);
	const gone = files.filter((file) => !isHere(file));
	const run = async (...args: string[]) => {
		const output = await git.run(...args);
		return output.code === 0 ? undefined : reasonOf(output);
	};
	const refused =
		(present.length && (await run("add", "--", ...present))) ||
		(gone.length &&
			(await run(
				...["rm", "--quiet", "--cached", "--ignore-unmatch", "--"],
				...gone,
			)));
	if (refused) return refused;
	// One that was only staged before it was deleted leaves nothing to commit.
	const changed = await changedFiles(project, files);
	return changed.length
		? run("commit", "--quiet", "--message", message, "--", ...changed)
		: undefined;
}

/**
 * Commits the factory's own files and brings them to the default branch. It
 * never forces a push. The person may work on in this folder while the guide
 * waits for an answer, so each attempt looks at everything again, asks about
 * what is new, and names the exact commit it pushes.
 */
export async function publish(
	walk: Walk,
	project: Project,
	message: string,
	approval: Approval,
) {
	const { git, branch } = project;
	let usePullRequest = false;
	let isRulePaused = false;
	/** Whether the rule lets these files in once an admin labels them. */
	let takesPullRequest = false;
	for (;;) {
		await checkFolder(walk, project);
		await approveTheRest(walk, project, approval);
		const { files, commits } = await unpublished(project);
		if (files.length) {
			const refused = await commit(project, message, files);
			if (refused) {
				walk.warn(`Git could not commit. It said: ${refused}`);
				await walk.pause("Press Enter when that is fixed, and I'll try again.");
				continue;
			}
			// What a hook added to it is looked at like any other commit.
			const [made] = (await unpublished(project)).commits;
			if (made) approval.commits.add(made.id);
			continue;
		}
		const [latest] = commits;
		if (!latest) return;
		if (usePullRequest) {
			if (await proposePullRequest(walk, project, latest.id, isRulePaused))
				return;
			usePullRequest = false;
		}
		const pushed = await git.run(
			"push",
			"--quiet",
			"origin",
			`${latest.id}:refs/heads/${branch}`,
		);
		if (pushed.code === 0) {
			await fetchBranch(project);
			walk.done(`Committed, and pushed to ${branch}`);
			if (isRulePaused) await turnRuleBackOn(walk, project);
			return;
		}
		const reason = reasonOf(pushed);
		walk.warn(
			`The files are in a commit on your computer, but GitHub did not take it. It said: ${reason}`,
		);
		if (/GH013|repository rule/i.test(reason) && (await isRuleOn(project))) {
			const isNews = !takesPullRequest;
			takesPullRequest = await takesLabel(project);
			if (!takesPullRequest) {
				// No label can clear a pull request yet.
				await turnRuleOff(
					walk,
					project,
					"It refuses these files, because it waits for a check that your version of the factory reports only on its own pull requests. Turn it off for a moment, one last time. I push then, and remind you to turn it on again.",
				);
				isRulePaused = true;
				continue;
			}
			usePullRequest = isNews;
			if (usePullRequest) continue;
		}
		if (/workflow.{0,3} scope/i.test(reason)) {
			walk.say(
				"Git's sign-in may not change workflow files yet. These two commands give it that right, in another window:",
			);
			walk.show(
				"gh auth refresh --hostname github.com --scopes workflow\ngh auth setup-git --hostname github.com",
			);
		}
		usePullRequest =
			(await walk.choose("What should I do?", [
				"Try again",
				`Use a pull request instead. Choose this when a rule protects ${branch}`,
			])) === 1;
	}
}
