import { existsSync } from "node:fs";
import { join } from "node:path";
import { clearingLabel } from "../../../../packages/contracts/src/index.js";
import {
	manifestPath,
	rulesetName,
} from "../../../../packages/installation/src/index.js";
import {
	changedFiles,
	checkFolder,
	currentBranch,
	factoryFiles,
	fetchBranch,
	isOnGitHub,
	isOnlyFactory,
	type Project,
	pages,
	reasonOf,
} from "./project.js";
import {
	explainWorkflowScope,
	isCleared,
	mergeForPerson,
	pullRequestState,
} from "./pull-request.js";
import {
	explainLabel,
	labelSteps,
	type Pause,
	partOf,
	ruleForPeople,
	turnRuleBackOn,
	turnRuleOff,
	whatHoldsBack,
	withPause,
} from "./settings.js";
import { isPassing } from "./tickets.js";
import type { Walk } from "./walk.js";
import {
	explainStart,
	explainWay,
	included,
	type OwnWay,
	type Way,
	wayTo,
} from "./way.js";

/** Branches of the guide itself, for projects that take only pull requests. */
const ownBranch = /^software-factory-files-([a-f0-9]{12})$/;

const waiting = {
	open: "The pull request with the factory's files is not merged yet.",
	closed: "Somebody closed the pull request without merging it.",
	none: "There is no pull request for the factory's files yet.",
};

/** Goes back to the default branch, with the pull request if it was merged. */
async function comeBack(
	walk: Walk,
	project: Project,
	proposed: string,
	isMerged: boolean,
) {
	const { git, branch } = project;
	await fetchBranch(project);
	if (!(await isOwnCommit(project, proposed)))
		walk.warn(
			`The branch ${proposed} has commits that I did not make. They stay on that branch, so look there if you miss something.`,
		);
	const switched = await git.run("switch", "--quiet", branch);
	if (switched.code !== 0)
		throw Error(`Git could not go back to ${branch}: ${reasonOf(switched)}`);
	if (!isMerged) return;
	const updated = await git.run(
		...["merge", "--ff-only", "--quiet", `origin/${branch}`],
	);
	if (updated.code === 0)
		return walk.done(`The pull request is merged, and your folder has it`);
	walk.done("The pull request is merged");
	walk.warn(
		`Your folder has new work on ${branch}, so I left it alone. This puts your work on top of what GitHub has:`,
	);
	walk.show(`git pull --rebase origin ${branch}`);
}

/** Whether a branch ends with the commit that the guide made it for. */
async function isOwnCommit({ git }: Project, proposed: string) {
	// The name says which commit that was.
	const latest = await git.read("rev-parse", proposed);
	return latest.startsWith(ownBranch.exec(proposed)?.[1] ?? latest);
}

/** What the guide can finish alone, if it may: its commit, and the way. */
async function whatIsOwn(project: Project, proposed: string) {
	const way = await wayTo(project);
	if (way.kind !== "pull-request" || way.obstacle) return undefined;
	const { git } = project;
	const commit = await git.read("rev-parse", proposed);
	const onGitHub = await git.run(
		"ls-remote",
		"origin",
		`refs/heads/${proposed}`,
	);
	return onGitHub.stdout.startsWith(commit) &&
		(await isOwnCommit(project, proposed)) &&
		(await isOnlyFactory(project, commit))
		? { commit, way }
		: undefined;
}

const sayStaysOpen = (walk: Walk) =>
	walk.say(
		"The pull request stays open on GitHub. Close it there if you don't need it.",
	);

/**
 * Waits for the pull request, then goes back to the default branch. A rule that
 * was turned off for it goes on again, also when nobody merges it.
 */
async function waitForMerge(
	walk: Walk,
	project: Project,
	proposed: string,
	pause: Pause,
) {
	const { branch } = project;
	let isMerged = false;
	while (!isMerged) {
		const state = await pullRequestState(project, proposed).catch((error) => {
			if (!isPassing(error)) throw error;
			walk.warn("I can't reach GitHub at the moment.");
			return undefined;
		});
		if (!state) {
			await walk.pause("Should I look again?", "Look again");
			continue;
		}
		if (state === "merged") {
			isMerged = true;
			break;
		}
		// What the factory in use can do may have changed since.
		await fetchBranch(project);
		walk.warn(waiting[state]);
		walk.show(pages(project).compare(branch, proposed));
		const rule = state === "open" ? await ruleForPeople(project) : "off";
		if (rule === "takes-label") await explainRule(walk, project, proposed);
		const look = {
			label: "Look again. I merged it",
			about: "I check on GitHub whether it is merged, and go on then.",
			does: "look",
		} as const;
		const forget = {
			label: `Forget it, and go back to ${branch}`,
			about: `Nothing is merged. The files stay on the branch ${proposed}.`,
			does: "forget",
		} as const;
		if (rule === "blocks") {
			pause.isOn = true;
			const answer = await walk.handOver(await whatHoldsBack(walk, project), {
				done: look,
				others: [forget],
			});
			if (answer === "done") continue;
			sayStaysOpen(walk);
			break;
		}
		// Whoever closed it may have had a reason.
		const own =
			state === "closed" ? undefined : await whatIsOwn(project, proposed);
		if (own) await explainStart(walk, project, own.way);
		const choice = await walk.choose(
			"How do you want to go on?",
			[
				...(own
					? [
							{
								label: "Finish it for me",
								about: `I ${state === "none" ? "open the pull request, " : ""}wait for your project's checks, ${own.way.needsLabel ? `add the label ${clearingLabel} in your name, ${project.isPublic ? "start the factory once, " : ""}` : ""}and merge it.`,
								does: "finish",
							} as const,
						]
					: []),
				look,
				forget,
			],
			// The first one can merge, so Enter alone must not take it.
			"look",
		);
		if (choice === "forget") {
			if (state === "open") sayStaysOpen(walk);
			break;
		}
		if (choice === "finish" && own)
			isMerged = await mergeForPerson(walk, project, {
				...own,
				proposed,
				title: await titleOf(project, own.commit),
			});
	}
	await comeBack(walk, project, proposed, isMerged);
	if (pause.isOn) await turnRuleBackOn(walk, project);
	return isMerged;
}

const titleOf = ({ git }: Project, commit: string) =>
	git.read("log", "-1", "--format=%s", commit);

/** Shows how to get past the rule, or that it does not stand in the way. */
async function explainRule(walk: Walk, project: Project, proposed: string) {
	const commit = await project.git.read("rev-parse", proposed);
	if (await isCleared(project, commit))
		walk.say(
			"The rule lets it through now. Only the merge is left, on the page of the pull request.",
		);
	else explainLabel(walk, project);
}

/**
 * Goes on where an earlier walk waited for its pull request. The answer is true
 * if that one took the factory out.
 */
export async function finishPullRequest(walk: Walk, project: Project) {
	const current = await currentBranch(project);
	if (!ownBranch.test(current)) return false;
	const wasRemoval = !existsSync(join(project.root, manifestPath));
	const isMerged = await withPause(walk, project, (pause) =>
		waitForMerge(walk, project, current, pause),
	);
	return isMerged && wasRemoval && !(await isOnGitHub(project));
}

/**
 * Brings a commit to a branch of its own, and from there to the default branch:
 * alone if the person said yes to that, or else with their help on GitHub.
 */
async function proposePullRequest(
	walk: Walk,
	project: Project,
	commit: string,
	{ pause, way }: { pause: Pause; way: OwnWay | undefined },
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
		const reason = reasonOf(pushed);
		walk.warn(
			`GitHub did not take a branch for the pull request. It said: ${reason}`,
		);
		if (/workflow.{0,3} scope/i.test(reason)) explainWorkflowScope(walk);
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
	if (way) {
		const title = await titleOf(project, commit);
		const input = { commit, proposed, title, way };
		if (await mergeForPerson(walk, project, input)) {
			await comeBack(walk, project, proposed, true);
			if (pause.isOn) await turnRuleBackOn(walk, project);
			return true;
		}
	} else {
		const needsLabel = (await ruleForPeople(project)) === "takes-label";
		walk.say(
			`The files are on GitHub now, on a branch of their own: ${proposed}. They still need a pull request, and its merge.`,
		);
		if (needsLabel)
			walk.say(
				`The rule "${rulesetName}" holds back pull requests that the factory did not review, and this is one. As an admin you can let it through with a label.`,
			);
		await walk.handOver(
			{
				steps: [
					'Press "Create pull request".',
					...(needsLabel ? labelSteps(project) : ["Merge it."]),
				],
				page: pages(project).compare(branch, proposed),
			},
			{
				done: {
					label: "I have merged it. Go on",
					about: "I check on GitHub that it is merged.",
				},
			},
		);
	}
	if (!(await waitForMerge(walk, project, proposed, pause)))
		walk.stop("The default branch stays as it was.");
	return true;
}

/**
 * What a person said yes to: files, commits that hold only such files, and the
 * way these go to the default branch.
 */
export class Approval {
	readonly files = new Set<string>();
	readonly commits = new Set<string>();
	#way: Way | undefined;

	/**
	 * Explains the way, unless that is done, and gives what to add to the question.
	 * Nobody gets further without a yes to it.
	 */
	async include(walk: Walk, project: Project) {
		const way = await wayTo(project);
		if (!this.#way || included(this.#way) !== included(way))
			await explainWay(walk, project, way);
		this.#way = way;
		return included(way);
	}
	/** Whether the person has read why this way is needed. */
	knows = (way: Way) => this.#way?.kind === way.kind;
	/** Whether a yes covered what the guide does on this way. */
	covers(way: Way) {
		const said = this.#way && included(this.#way);
		return said === included(way);
	}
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
	const more = await approval.include(walk, project);
	if (
		!(await walk.confirm(
			`Should they go to ${project.branch} together with what I do${more}?`,
			{
				yes: "take them along",
				no: "send nothing, and stop the guide here",
			},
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
export const publish = (
	walk: Walk,
	project: Project,
	message: string,
	approval: Approval,
) =>
	withPause(walk, project, (pause) =>
		bringToGitHub(walk, project, message, approval, pause),
	);

async function bringToGitHub(
	walk: Walk,
	project: Project,
	message: string,
	approval: Approval,
	pause: Pause,
) {
	const { git, branch } = project;
	/** Somebody chose a pull request, or one on which the guide needs help. */
	let isByHand = false;
	let isBranchRefused = false;
	for (;;) {
		await checkFolder(walk, project);
		await approveTheRest(walk, project, approval);
		const { files, commits } = await unpublished(project);
		if (files.length) {
			const refused = await commit(project, message, files);
			if (refused) {
				walk.warn(`Git could not commit. It said: ${refused}`);
				await walk.pause(
					"Fix that in your project first, then come back here.",
					"I have fixed it. Try again",
				);
				continue;
			}
			// What a hook added to it is looked at like any other commit.
			const [made] = (await unpublished(project)).commits;
			if (made) approval.commits.add(made.id);
			continue;
		}
		const [latest] = commits;
		if (!latest) return;
		// The person may have made one while they were asked about the others.
		if (commits.some(({ id }) => !approval.commits.has(id))) continue;
		const way = isByHand ? undefined : await wayTo(project);
		if (way?.kind === "rule-off") {
			pause.isOn = true;
			await turnRuleOff(
				walk,
				project,
				`${partOf(1)}Turn the rule "${rulesetName}" off. It is on and refuses these files. ${approval.knows(way) ? "" : `${way.why} `}You turn it on again in a moment, in part 3.`,
			);
			continue;
		}
		if (isByHand || (way?.kind === "pull-request" && !isBranchRefused)) {
			const own =
				way?.kind === "pull-request" && !way.obstacle ? way : undefined;
			if (own) await askAboutWay(walk, project, approval, own);
			if (
				await proposePullRequest(walk, project, latest.id, {
					pause,
					way: own,
				})
			)
				return;
			isByHand = false;
			isBranchRefused = true;
		}
		const pushed = await git.run(
			"push",
			"--quiet",
			"origin",
			`${latest.id}:refs/heads/${branch}`,
		);
		if (pushed.code === 0) {
			await fetchBranch(project);
			if (!pause.isOn) return walk.done(`Committed, and pushed to ${branch}`);
			walk.done(
				`${partOf(2)}I committed the files, and pushed them to ${branch}`,
			);
			return turnRuleBackOn(walk, project, partOf(3));
		}
		const reason = reasonOf(pushed);
		walk.warn(
			`The files are in a commit on your computer, but GitHub did not take it. It said: ${reason}`,
		);
		if (/workflow.{0,3} scope/i.test(reason)) explainWorkflowScope(walk);
		isByHand =
			(await walk.choose("What should I do?", [
				{
					label: "Try again",
					about: "Choose this when you have fixed what GitHub says above.",
					does: "push",
				},
				{
					label: "Use a pull request instead",
					about: `Choose this when a rule protects ${branch}. I bring the files to a branch of their own, and you merge them on GitHub.`,
					does: "pull request",
				},
			])) === "pull request";
		isBranchRefused = false;
	}
}

/** Asks again if the yes did not cover this. A rule can come on after it. */
async function askAboutWay(
	walk: Walk,
	project: Project,
	approval: Approval,
	way: OwnWay,
) {
	if (approval.covers(way)) return;
	await explainWay(walk, project, way);
	if (
		!(await walk.confirm(`Should I do all of that${included(way)}?`, {
			yes: "do all of it",
			no: "push nothing, and stop the guide here",
		}))
	)
		walk.stop(
			"Nothing was pushed. The files are in a commit on your computer.",
		);
}
