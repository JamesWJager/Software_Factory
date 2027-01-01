import { z } from "zod";
import { gateReader } from "../../../../adapters/github/src/gate.js";
import { GitHubError } from "../../../../adapters/github/src/http.js";
import {
	type ProjectConfig,
	parseProjectConfig,
} from "../../../../packages/config/src/index.js";
import {
	clearingLabel,
	isClearingLabel,
	mergeCheck,
} from "../../../../packages/contracts/src/index.js";
import { workflowPath } from "../../../../packages/distribution/src/index.js";
import { configPath } from "../../../../packages/installation/src/index.js";
import { judgeChecks } from "../../../../packages/pipeline/src/gate.js";
import type { Project } from "./project.js";
import type { Walk } from "./walk.js";
import type { OwnWay } from "./way.js";

/** Why the guide leaves the rest to the person. */
class Obstacle extends Error {}

const listedSchema = z.object({
	number: z.number(),
	state: z.string(),
	merged_at: z.string().nullable(),
	base: z.object({ ref: z.string() }),
});
const pullSchema = z.object({
	state: z.string(),
	merged: z.boolean(),
	head: z.object({ sha: z.string() }),
	base: z.object({ ref: z.string() }),
	labels: z.array(z.object({ name: z.string() })),
});
const checkSchema = z.object({
	id: z.number(),
	conclusion: z.string().nullable(),
	external_id: z.string().nullish(),
	output: z.object({ title: z.string().nullish() }).nullish(),
	app: z.object({ id: z.number() }).nullable(),
});

const pullRequestsOf = async ({ client, branch }: Project, proposed: string) =>
	(
		await client.list(
			`/pulls?state=all&head=${client.owner}:${proposed}`,
			listedSchema,
		)
	).filter(({ base }) => base.ref === branch);

/** What became of the pull request for a branch, by GitHub's own account. */
export async function pullRequestState(project: Project, proposed: string) {
	const found = await pullRequestsOf(project, proposed);
	if (found.some(({ merged_at }) => merged_at)) return "merged";
	if (found.some(({ state }) => state === "open")) return "open";
	return found.length ? "closed" : "none";
}

/** The choices of the factory in use, which decides about the pull request. */
async function configInUse({ git, branch }: Project) {
	const { code, stdout } = await git.run(
		"show",
		`origin/${branch}:${configPath}`,
	);
	if (code !== 0) return undefined;
	try {
		return parseProjectConfig(stdout);
	} catch {
		// An earlier version may have written what this one does not read.
		return undefined;
	}
}

/** The latest merge check that the review App reported on a commit. */
async function latestMergeCheck(
	{ client }: Project,
	config: ProjectConfig | undefined,
	commit: string,
) {
	const reviewer = config?.identities.review?.appId;
	const found = await client.list(
		`/commits/${commit}/check-runs?check_name=${encodeURIComponent(mergeCheck)}&filter=latest`,
		checkSchema,
		"check_runs",
	);
	return found
		.filter(({ app }) => reviewer === undefined || app?.id === reviewer)
		.sort((a, b) => b.id - a.id)[0];
}

/** Whether the merge rule lets a commit through now. */
export const isCleared = async (project: Project, commit: string) =>
	(await latestMergeCheck(project, await configInUse(project), commit))
		?.conclusion === "success";

/** What GitHub said, without the address that the guide asked. */
const saidBy = ({ message }: GitHubError) =>
	message.replace(/^GitHub answered \d+ to \S+ \S+: /, "");

const second = 1_000;
const pause = 10 * second;
/**
 * How often the guide looks: 30 minutes for the project's checks, of which 5 are
 * for the first one to start, and 15 for the factory.
 */
const looks = { project: 180, start: 30, factory: 90 };
const pagesOf = ({ repository }: Project) => ({
	pull: (number: number) => `https://github.com/${repository}/pull/${number}`,
	actions: `https://github.com/${repository}/actions`,
});

/** Trouble that passes by itself, such as a lost connection. */
export const isPassing = (error: unknown): error is GitHubError =>
	error instanceof GitHubError &&
	["unavailable", "rate-limited"].includes(error.kind);

/** The command that lets the GitHub CLI change workflow files. */
export function explainWorkflowScope(walk: Walk) {
	walk.say(
		"Your sign-in may not change workflow files yet. These two commands give it that right, in another window:",
	);
	walk.show(
		"gh auth refresh --hostname github.com --scopes workflow\ngh auth setup-git --hostname github.com",
	);
}

/**
 * Does everything from the pull request to its merge, after a yes to all of it.
 * It labels and merges only the exact commit that it was given. Answers whether
 * the commit is merged. If not, it has said why.
 */
export async function mergeForPerson(
	walk: Walk,
	project: Project,
	input: { commit: string; proposed: string; title: string; way: OwnWay },
) {
	try {
		await carryOut(walk, project, input);
		return true;
	} catch (error) {
		if (error instanceof Obstacle) walk.warn(error.message);
		else if (error instanceof GitHubError) {
			walk.warn(`GitHub did not do that. It said: ${saidBy(error)}`);
			if (/workflow.{0,3} scope/i.test(error.message)) {
				explainWorkflowScope(walk);
				walk.say(
					"Then stop me with Ctrl+C and start me again, because I go on with the sign-in from before. Or merge it on the page yourself.",
				);
			}
			if (/up.to.date/i.test(error.message))
				walk.say(
					`Your project wants a pull request to have the latest ${project.branch}, and that moved on. Forget this one and start me again, and I make a new one.`,
				);
		} else throw error;
		return false;
	}
}

async function carryOut(
	walk: Walk,
	project: Project,
	{ commit, proposed, title, way }: Parameters<typeof mergeForPerson>[2],
) {
	const { client, branch, isPublic } = project;
	const { machine } = walk;
	const config = await configInUse(project);
	const number = await openPullRequest(project, proposed, title, way);
	const page = pagesOf(project);
	walk.say(`This is the pull request, number ${number}:`);
	walk.show(page.pull(number));
	walk.say(
		"I wait for GitHub now, which can take some minutes. If you stop me with Ctrl+C, I go on here next time.",
	);

	/** Reads the pull request, as long as it still holds what I made. */
	async function read() {
		const pull = await client.get(`/pulls/${number}`, pullSchema);
		if (pull.merged) return pull;
		if (pull.state !== "open")
			throw new Obstacle("Somebody closed the pull request.");
		if (pull.base.ref !== branch)
			throw new Obstacle(
				"Somebody pointed the pull request at another branch, so I leave it alone.",
			);
		if (pull.head.sha !== commit)
			throw new Obstacle(
				`The branch ${proposed} has commits that I did not make, so I leave the pull request alone.`,
			);
		return pull;
	}
	/** Waits before each look, so that GitHub can catch up. */
	async function waitFor<T>(
		times: number,
		look: (count: number) => Promise<T | undefined>,
	) {
		for (let count = 0; count < times; count++) {
			await machine.wait(pause);
			const found = await look(count).catch((error) => {
				// A computer that slept or lost its connection looks again.
				if (isPassing(error) && count + 1 < times) return undefined;
				throw error;
			});
			if (found !== undefined) return found;
		}
		return undefined;
	}

	const apps = [config?.identities.engineering, config?.identities.review];
	const gate = gateReader(client, {
		apps: apps.flatMap((app) => app?.appId ?? []),
	});
	/** Nothing while the project's own checks still run. */
	async function judge() {
		const found = await gate.checks(commit);
		const required = [...(config?.checks?.required ?? []), ...way.required];
		const verdict = judgeChecks({ checks: { required } }, found);
		if (verdict.state === "failed")
			throw new Obstacle(
				`A check of your project failed: ${verdict.failed.map(({ name }) => name).join(", ")}. So I don't merge this.`,
			);
		const stopped = verdict.incomplete.filter((name) =>
			found.some((check) => check.name === name),
		);
		if (verdict.state === "incomplete" && stopped.length)
			throw new Obstacle(
				`A check of your project was stopped: ${stopped.join(", ")}. Run it again on the page.`,
			);
		return verdict.allowMerge ? verdict.state : undefined;
	}

	const checked = await waitFor(looks.project, async (count) => {
		if ((await read()).merged) return "merged";
		// The checks of a new pull request take a moment to appear.
		if (count < 3) return undefined;
		const state = await judge();
		const isExpected = Boolean(config?.checks?.workflows?.length);
		return state === "none" && isExpected && count < looks.start
			? undefined
			: state;
	});
	if (!checked)
		throw new Obstacle(
			"Your project's checks have no result after 30 minutes.",
		);
	if (checked !== "merged")
		walk.done(
			checked === "none"
				? "Your project runs no checks on this"
				: "Your project's own checks have passed",
		);

	if (way.needsLabel && !(await read()).merged) await clear();

	async function clear() {
		const before = await latestMergeCheck(project, config, commit);
		const { labels } = await read();
		const isLabeled = labels.some(isClearingLabel);
		if (isLabeled && before?.conclusion === "success") return;
		const label = `/issues/${number}/labels`;
		const takeOff = () =>
			client
				.send(
					"DELETE",
					`${label}/${encodeURIComponent(clearingLabel)}`,
					undefined,
					z.unknown(),
				)
				.catch((error) => {
					if (!(error instanceof GitHubError) || error.kind !== "not-found")
						throw error;
				});
		// GitHub reports only a label that is new.
		if (isLabeled) await takeOff();
		await client.send("POST", label, { labels: [clearingLabel] }, z.unknown());
		walk.say(
			`I added the label ${clearingLabel}. Now the factory has to answer with its check.`,
		);
		const answer = await waitFor(looks.factory, async (count) => {
			// No label reaches the factory in a public repository.
			if (isPublic && count === 0) await wakeFactory(project);
			const pull = await read().catch(async (error) => {
				// It must not clear what somebody else pushed in that moment.
				if (error instanceof Obstacle) await takeOff();
				throw error;
			});
			if (pull.merged) return "merged";
			const check = await latestMergeCheck(project, config, commit);
			const isNew =
				check &&
				check.id > (before?.id ?? 0) &&
				// About an earlier label, or not the last word.
				!/-(withdrawn|waiting)-/.test(check.external_id ?? "");
			if (isNew && check.conclusion === "success") return "cleared";
			if (!pull.labels.some(isClearingLabel))
				throw new Obstacle(
					"The factory or somebody else took the label off again. A comment on the pull request may say why.",
				);
			if (isNew)
				throw new Obstacle(
					`The factory does not let it through yet. It says: ${check.output?.title ?? check.conclusion}`,
				);
			return undefined;
		});
		if (!answer)
			throw new Obstacle(
				`The factory has not answered after 15 minutes. Its runs are here: ${page.actions}`,
			);
		walk.done(`The check "${mergeCheck}" has passed`);
	}

	// One that started late may have failed meanwhile.
	await judge();
	await merge();

	async function merge() {
		const allowed = await client.get(
			"",
			z.object({
				allow_squash_merge: z.boolean().optional(),
				allow_merge_commit: z.boolean().optional(),
				allow_rebase_merge: z.boolean().optional(),
			}),
		);
		const method = [
			{ name: "squash", isOn: allowed.allow_squash_merge },
			{ name: "merge", isOn: allowed.allow_merge_commit },
			{ name: "rebase", isOn: allowed.allow_rebase_merge },
		].find(
			({ name, isOn }) =>
				isOn !== false && (way.methods?.includes(name) ?? true),
		);
		for (let attempt = 1; ; attempt++) {
			if ((await read()).merged) return;
			try {
				await client.send(
					"PUT",
					`/pulls/${number}/merge`,
					{ sha: commit, ...(method && { merge_method: method.name }) },
					z.unknown(),
				);
				return;
			} catch (error) {
				// It may have worked, or GitHub may still be catching up.
				const isFinal =
					error instanceof GitHubError &&
					["forbidden", "not-found", "unauthorized"].includes(error.kind);
				if (!(error instanceof GitHubError) || isFinal || attempt === 4) {
					if ((await read()).merged) return;
					throw error;
				}
				await machine.wait(pause);
			}
		}
	}
}

/** Finds the open pull request of a branch, or opens one. */
async function openPullRequest(
	project: Project,
	proposed: string,
	title: string,
	{ needsLabel }: OwnWay,
) {
	const open = async () =>
		(await pullRequestsOf(project, proposed)).find(
			({ state }) => state === "open",
		)?.number;
	const existing = await open();
	if (existing !== undefined) return existing;
	const { client, branch } = project;
	try {
		const { number } = await client.send(
			"POST",
			"/pulls",
			{
				title,
				head: proposed,
				base: branch,
				body: `The setup guide of the Software Factory opened this for an admin of this repository. It changes only the factory's own files.\n\nOnce the project's checks have passed, the guide ${needsLabel ? `adds the label \`${clearingLabel}\`, which lets this in without a review by the factory, and ` : ""}merges it.`,
			},
			z.object({ number: z.number() }),
		);
		return number;
	} catch (error) {
		// The answer can get lost after GitHub has opened it.
		const number = error instanceof GitHubError ? await open() : undefined;
		if (number === undefined) throw error;
		return number;
	}
}

/** Starts the factory, as its hourly start would. Without it, that one comes. */
const wakeFactory = ({ client, branch }: Project) =>
	client
		.send(
			"POST",
			`/actions/workflows/${workflowPath.split("/").at(-1)}/dispatches`,
			{ ref: branch },
			z.unknown(),
		)
		.catch((error) => {
			if (!(error instanceof GitHubError)) throw error;
		});
