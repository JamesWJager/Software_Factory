import { z } from "zod";
import type { ProjectCheck } from "../../../packages/contracts/src/index.js";
import { factoryJob } from "../../../packages/distribution/src/index.js";
import { writeAccess } from "./access.js";
import type { GitHubClient } from "./client.js";

const runSchema = z.object({
	name: z.string(),
	status: z.string(),
	conclusion: z.string().nullable(),
	output: z
		.object({ title: z.string().nullish(), summary: z.string().nullish() })
		.nullish(),
	app: z.object({ id: z.number(), slug: z.string().nullish() }).nullable(),
});
const statusSchema = z.object({
	context: z.string(),
	state: z.string(),
	description: z.string().nullish(),
});
const reviewSchema = z.object({
	state: z.string(),
	commit_id: z.string().nullish(),
	submitted_at: z.string().nullish(),
	user: z.object({ login: z.string(), type: z.string() }).nullable(),
});

const suiteSchema = z.object({
	created_at: z.string().nullish(),
	conclusion: z.string().nullish(),
	app: z.object({ id: z.number() }).nullish(),
});

/** What GitHub's conclusions say about a change. Anything else is a failure. */
const conclusions: Record<string, ProjectCheck["state"]> = {
	success: "passed",
	neutral: "passed",
	skipped: "skipped",
	cancelled: "stopped",
	stale: "stopped",
	action_required: "stopped",
	startup_failure: "stopped",
};
/** Time for GitHub to list the checks that a push starts. */
const settling = 30_000;

/** Reads what a project's own checks and people say about a pull request. */
export function gateReader(
	client: GitHubClient,
	/** The factory's Apps. Its own checks say nothing about a change. */
	{ apps }: { apps: number[] },
) {
	const canWrite = writeAccess(client);

	async function list(head: string): Promise<ProjectCheck[]> {
		const runs = await client.list(
			`/commits/${head}/check-runs?filter=latest`,
			runSchema,
			"check_runs",
		);
		const statuses = await client.list(
			`/commits/${head}/status`,
			statusSchema,
			"statuses",
		);
		/** Whoever names a check may put anything into its name. */
		const plain = (name: string) => name.replace(/\s+/g, " ").trim();
		return [
			...runs
				.filter(
					({ app, name }) =>
						!apps.includes(app?.id ?? 0) &&
						!(app?.slug === "github-actions" && name.startsWith(factoryJob)),
				)
				.map(({ name, status, conclusion, output }) => ({
					name: plain(name),
					state:
						status !== "completed" || conclusion === null
							? ("pending" as const)
							: (conclusions[conclusion] ?? ("failed" as const)),
					detail: [conclusion, output?.title, output?.summary]
						.filter(Boolean)
						.join("\n"),
				})),
			...statuses.map(({ context, state, description }) => ({
				name: plain(context),
				state:
					state === "pending"
						? ("pending" as const)
						: state === "success"
							? ("passed" as const)
							: ("failed" as const),
				detail: description ?? "",
			})),
		];
	}

	const suitesOf = (head: string) =>
		client.list(`/commits/${head}/check-suites`, suiteSchema, "check_suites");

	/**
	 * When a commit reached GitHub, by GitHub's clock. Every App that reports
	 * checks gets a suite at that moment, and one that was installed later adds its
	 * own later. The date in the commit is whatever its author's computer said.
	 * A commit that was on another branch before has the time it came there.
	 */
	async function pushedAt(head: string) {
		const suites = await suitesOf(head);
		const times = suites.map((suite) => Date.parse(suite.created_at ?? ""));
		// Nothing is younger than infinity, so a person has to look again.
		return Math.min(...times.filter((time) => !Number.isNaN(time)));
	}

	return {
		/**
		 * The latest result of every check that the project runs on a commit.
		 * `isNew` says that it was just pushed, so checks may still appear.
		 */
		async checks(
			head: string,
			{ isNew = false } = {},
		): Promise<ProjectCheck[]> {
			const found = await list(head);
			if (found.length || !isNew) return found;
			await client.wait(settling);
			return list(head);
		},

		pushedAt,

		/**
		 * Whether GitHub holds workflows back until a person approves them, as for a
		 * pull request of somebody new. They are in no list of checks until then.
		 */
		async isHeldBack(head: string) {
			return (await suitesOf(head)).some(
				({ app, conclusion }) =>
					conclusion === "action_required" && !apps.includes(app?.id ?? 0),
			);
		},

		/**
		 * What people with write access decided in reviews on GitHub. An approval
		 * covers one commit, and has to be younger than its push. After an update
		 * from the default branch, GitHub moves an approval along to the new commit,
		 * which nobody has looked at. An objection stands until the person who made it, or
		 * somebody who dismisses it, takes it back.
		 */
		async people(pullRequest: number, head: string) {
			const reviews = await client.list(
				`/pulls/${pullRequest}/reviews`,
				reviewSchema,
			);
			const latest = new Map<string, z.infer<typeof reviewSchema>>();
			for (const review of reviews)
				if (review.user?.type === "User" && review.state !== "COMMENTED")
					latest.set(review.user.login, review);
			let approvedBy: string | undefined;
			const objections: string[] = [];
			let pushed: number | undefined;
			for (const [login, review] of latest) {
				const { state, commit_id: commit, submitted_at: submitted } = review;
				const approves = state === "APPROVED" && commit === head;
				const objects = state === "CHANGES_REQUESTED";
				if ((!approves && !objects) || !(await canWrite(login))) continue;
				if (objects) objections.push(login);
				else {
					pushed ??= await pushedAt(head);
					if (Date.parse(submitted ?? "") > pushed) approvedBy ??= login;
				}
			}
			return { approvedBy, objections };
		},
	};
}
