import { existsSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { manifestPath } from "../../../../packages/installation/src/index.js";
import {
	changedFiles,
	checkFolder,
	currentBranch,
	distance,
	factoryFiles,
	fetchBranch,
	isOnGitHub,
	type Project,
	pages,
	reasonOf,
} from "./project.js";
import type { Walk } from "./walk.js";

/** Branches of the guide itself, for projects that take only pull requests. */
const ownBranch = /^software-factory-files-[a-f0-9]{7,40}$/;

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

/** Waits for the pull request, then goes back to the default branch. */
async function waitForMerge(walk: Walk, project: Project, proposed: string) {
	const { git, branch } = project;
	let isMerged = true;
	for (;;) {
		const state = await pullRequestState(project, proposed);
		if (state === "merged") break;
		walk.warn(waiting[state]);
		walk.show(pages(project).compare(branch, proposed));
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
	const switched = await git.run("switch", "--quiet", branch);
	if (switched.code !== 0)
		throw Error(`Git could not go back to ${branch}: ${reasonOf(switched)}`);
	if (isMerged) {
		await git.read("merge", "--ff-only", "--quiet", `origin/${branch}`);
		walk.done(`The pull request is merged, and your folder has it`);
	}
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

/** Moves the commit to a branch of its own, and asks for a merge on GitHub. */
async function proposePullRequest(walk: Walk, project: Project) {
	const { git, branch } = project;
	const commit = await git.read("rev-parse", "--short", "HEAD");
	const proposed = `software-factory-files-${commit}`;
	// First to GitHub, so that nothing here has moved if that fails.
	const pushed = await git.run(
		"push",
		"--quiet",
		"origin",
		`HEAD:refs/heads/${proposed}`,
	);
	if (pushed.code !== 0) {
		walk.warn(`GitHub refused that too. It said: ${reasonOf(pushed)}`);
		return false;
	}
	await git.read("switch", "--quiet", "-C", proposed);
	await git.read("branch", "--force", branch, `origin/${branch}`);
	walk.say(
		`The files are on the branch ${proposed}. On the page, press "Create pull request", and then merge it.`,
	);
	await walk.openPage(
		pages(project).compare(branch, proposed),
		"Here you can open the pull request",
	);
	await walk.pause("Press Enter once it is merged.");
	if (!(await waitForMerge(walk, project, proposed)))
		walk.stop("The default branch stays as it was.");
	return true;
}

/** What the factory's files here have that GitHub does not. */
export async function unpublished(project: Project) {
	const files = await changedFiles(project, await factoryFiles(project));
	const { ahead } = await distance(project);
	return { files, ahead };
}

/** Commits these files and nothing else, also when some of them are gone. */
async function commit(
	walk: Walk,
	project: Project,
	message: string,
	files: string[],
) {
	const { git, root } = project;
	await walk.untilFixed(async () => {
		// Git no longer knows a deleted file that an earlier attempt staged.
		const present = files.filter((file) => existsSync(join(root, file)));
		for (const args of [
			...(present.length ? [["add", "--", ...present]] : []),
			["commit", "--quiet", "--message", message, "--", ...files],
		]) {
			const output = await git.run(...args);
			if (output.code !== 0)
				return { text: `Git could not commit. It said: ${reasonOf(output)}` };
		}
		return undefined;
	});
}

/**
 * Commits the factory's own files, which the person said yes to, and brings them
 * to the default branch. It never forces a push. The person may have worked on in
 * this folder while the guide waited, so it looks again before each push.
 */
export async function publish(walk: Walk, project: Project, message: string) {
	const { git, branch } = project;
	for (;;) {
		await checkFolder(walk, project);
		const { files, ahead } = await unpublished(project);
		if (files.length) await commit(walk, project, message, files);
		else if (!ahead) return;
		// A hook could have added to the commit.
		await checkFolder(walk, project);
		const pushed = await git.run(
			"push",
			"--quiet",
			"origin",
			`HEAD:refs/heads/${branch}`,
		);
		if (pushed.code === 0) {
			await fetchBranch(project);
			if ((await distance(project)).ahead)
				throw Error(
					`Git pushed the files, but they are not on ${branch} at GitHub. Look at where your remote "origin" pushes to.`,
				);
			walk.done(`Committed, and pushed to ${branch}`);
			return;
		}
		const reason = reasonOf(pushed);
		walk.warn(
			`The files are in a commit on your computer, but GitHub did not take it. It said: ${reason}`,
		);
		if (/workflow.{0,3} scope/i.test(reason)) {
			walk.say(
				"Git's sign-in may not change workflow files yet. These two commands give it that right, in another window:",
			);
			walk.show(
				"gh auth refresh --hostname github.com --scopes workflow\ngh auth setup-git --hostname github.com",
			);
		}
		const answer = await walk.choose("What should I do?", [
			"Try again",
			`Use a pull request instead. Choose this when a rule protects ${branch}`,
		]);
		if (answer === 1 && (await proposePullRequest(walk, project))) return;
	}
}
