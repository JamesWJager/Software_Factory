import {
	changedFiles,
	distance,
	factoryFiles,
	type Project,
	pages,
	reasonOf,
} from "./project.js";
import type { Walk } from "./walk.js";

/** Branches of the guide itself, for projects that take only pull requests. */
const ownBranch = /^software-factory-files-[a-f0-9]{7,40}$/;

async function currentBranch({ git }: Project) {
	return (await git.run("symbolic-ref", "--short", "-q", "HEAD")).stdout.trim();
}

/** Waits for the pull request with the factory's files, then goes back. */
async function waitForMerge(walk: Walk, project: Project, proposed: string) {
	const { git, branch } = project;
	await walk.untilFixed(async () => {
		const fetched = await git.run("fetch", "--quiet", "origin", branch);
		if (fetched.code !== 0)
			return { text: `Git could not ask GitHub: ${reasonOf(fetched)}` };
		await git.read("update-ref", `refs/remotes/origin/${branch}`, "FETCH_HEAD");
		// However it was merged, the files are what counts.
		const { code } = await git.run(
			"diff",
			"--quiet",
			`origin/${branch}`,
			proposed,
			"--",
			...(await factoryFiles(project)),
		);
		return code === 0
			? undefined
			: {
					text: "The pull request with the factory's files is not merged yet.",
					steps: ["Open the pull request on GitHub.", "Merge it."],
					page: pages(project).compare(branch, proposed),
				};
	});
	await git.read("switch", "--quiet", branch);
	await git.read("merge", "--ff-only", "--quiet", `origin/${branch}`);
	walk.done(`The files are on ${branch} now`);
}

/** Goes on where an earlier walk waited for its pull request. */
export async function finishPullRequest(walk: Walk, project: Project) {
	const current = await currentBranch(project);
	if (ownBranch.test(current)) await waitForMerge(walk, project, current);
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
	await waitForMerge(walk, project, proposed);
	return true;
}

/**
 * Commits the factory's own files and nothing else, and brings them to the
 * default branch. It never forces a push. Finishing a half-done attempt and
 * starting a new one are the same thing.
 */
export async function publish(walk: Walk, project: Project, message: string) {
	const { git, branch } = project;
	await walk.untilFixed(async () => {
		const files = await changedFiles(project, await factoryFiles(project));
		if (!files.length) return undefined;
		for (const args of [
			["add", "--all", "--", ...files],
			["commit", "--quiet", "--message", message, "--", ...files],
		]) {
			const output = await git.run(...args);
			if (output.code !== 0)
				return { text: `Git could not commit. It said: ${reasonOf(output)}` };
		}
		return undefined;
	});
	for (;;) {
		if ((await distance(project)).ahead === 0) return;
		const pushed = await git.run(
			"push",
			"--quiet",
			"origin",
			`HEAD:refs/heads/${branch}`,
		);
		if (pushed.code === 0) {
			// Not every setup of Git keeps track of what it pushed.
			await git.read("update-ref", `refs/remotes/origin/${branch}`, "HEAD");
			walk.done(`Committed, and pushed to ${branch}`);
			return;
		}
		const reason = reasonOf(pushed);
		walk.warn(
			`The files are in a commit on your computer, but GitHub did not take it. It said: ${reason}`,
		);
		if (/workflow.{0,3} scope/i.test(reason)) {
			walk.say(
				"Your sign-in may not change workflow files yet. Run this in another window:",
			);
			walk.show("gh auth refresh --hostname github.com --scopes workflow");
			await walk.pause("Press Enter when that is done, and I'll try again.");
			continue;
		}
		const answer = await walk.choose("What should I do?", [
			"Try again",
			`Use a pull request instead. Choose this when a rule protects ${branch}`,
		]);
		if (answer === 1 && (await proposePullRequest(walk, project))) return;
	}
}
