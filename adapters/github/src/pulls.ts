import { z } from "zod";
import {
	type MergeResult,
	type Merging,
	mergeMethod,
	type PullRequests,
} from "../../../packages/claims/src/index.js";
import type { Change } from "../../../packages/contracts/src/index.js";
import { workflowPath } from "../../../packages/distribution/src/index.js";
import type { TicketRecord } from "../../../packages/lifecycle/src/index.js";
import type { PullRequestMerger } from "../../../packages/pipeline/src/index.js";
import { HeldBack } from "../../../packages/switches/src/index.js";
import type { GitHubClient } from "./client.js";
import { commenter } from "./comments.js";
import { createdSchema, moveRef, readRef, sha } from "./git.js";
import { GitHubError } from "./http.js";
import { inert } from "./text.js";

const commitSchema = z.object({
	sha,
	message: z.string(),
	tree: z.object({ sha }),
	parents: z.array(z.object({ sha })),
});
const treeSchema = z.object({
	truncated: z.boolean().optional(),
	tree: z.array(
		z.object({ path: z.string(), sha: z.string(), mode: z.string() }),
	),
});
type Commit = z.infer<typeof commitSchema>;
const pullSchema = z.object({
	number: z.number(),
	title: z.string(),
	body: z.string().nullish(),
	state: z.enum(["open", "closed"]),
	merged: z.boolean(),
	/** False when both sides changed the same lines. Null until GitHub knows. */
	mergeable: z.boolean().nullish(),
	merge_commit_sha: sha.nullish(),
	merged_by: z.object({ login: z.string() }).nullish(),
	user: z.object({ login: z.string() }).nullish(),
	head: z.object({
		sha,
		ref: z.string(),
		// Somebody can delete their fork.
		repo: z.object({ full_name: z.string() }).nullish(),
	}),
	base: z.object({ ref: z.string() }),
});
const mergedSchema = z.object({ sha, merged: z.literal(true) });
const listedSchema = z.object({
	number: z.number(),
	state: z.enum(["open", "closed"]),
	merged_at: z.string().nullable(),
	head: z.object({ sha }),
	base: z.object({ ref: z.string() }),
	user: z.object({ login: z.string() }).nullable(),
});

const comparisonSchema = z.object({
	merge_base_commit: z.object({ sha }),
	files: z
		.array(
			z.object({
				filename: z.string(),
				previous_filename: z.string().optional(),
				additions: z.number(),
				deletions: z.number(),
				status: z.string(),
				sha: sha.nullish(),
			}),
		)
		.optional(),
});
const emptyBlob = "e69de29bb2d1d6434b8b29ae775ad8c2e48c5391";
/** GitHub lists no more files than this, and does not say that some are left out. */
const mostFiles = 300;

type Subject = Pick<
	TicketRecord,
	"ticket" | "pastMerges" | "authorizedBy" | "authorizedVia"
>;
/** One branch per ticket, and another for a fix after each merge. */
function branchOf({ ticket, pastMerges = [] }: Subject) {
	const round = pastMerges.length + 1;
	return `factory/ticket-${ticket}${round > 1 ? `-${round}` : ""}`;
}

/** The ticket that a branch of the factory belongs to. */
export function ticketOfBranch(branch: string) {
	const [, ticket] =
		/^factory\/ticket-([1-9]\d{0,9})(-\d+)?$/.exec(branch) ?? [];
	return ticket === undefined ? undefined : Number(ticket);
}

/**
 * The last lines of a commit message, which name the agent and then the run that
 * made it. The words of an agent cannot contain such lines themselves.
 */
const agentTrailer = "Factory-Agent: ";
const runTrailer = "Factory-Run: ";
const ticketTrailer = (ticket: number | undefined) => `Refs #${ticket}`;
/** Nobody has checked an agent's description when its pull request opens. */
const whoseWord =
	"The agent wrote this description, including what it says about tests. The checks on this pull request do not rely on it.";
const readTrailer = (line: string | undefined, trailer: string) =>
	line?.startsWith(trailer) ? line.slice(trailer.length) : undefined;
const runOf = ({ message }: Commit) =>
	readTrailer(message.trimEnd().split("\n").at(-1), runTrailer);

/** Whether a commit holds what a run made, wherever it is now. */
export const isAgentsCommit = async (client: GitHubClient, id: string) =>
	runOf(await client.get(`/git/commits/${id}`, commitSchema)) !== undefined;

export type Publication = {
	record: Subject & Pick<TicketRecord, "head">;
	runId: string;
	/** The agent that made the change. All of them share one App. */
	agent: string;
	change: Change;
	title: string;
	description: string;
};

/** GitHub said no, and it would say so again. */
const isRefused = (error: unknown): error is GitHubError =>
	error instanceof GitHubError &&
	["forbidden", "not-found", "invalid"].includes(error.kind);

/** An odd answer to one write can be a passing fault, so this asks for more. */
const isAboutPermission = (error: unknown) =>
	isRefused(error) &&
	(error.kind !== "invalid" || /workflow/i.test(error.message));

/**
 * Publishes changes as pull requests. Everything a repeated attempt needs to
 * know is on GitHub: the commit names its run, and the branch names its ticket.
 * `self` is the login of the App whose token the client uses.
 */
export function pullRequests(
	client: GitHubClient,
	{
		self,
		baseBranch,
		nameOf = (agent) => agent,
	}: {
		self: string;
		baseBranch: string;
		/** What people call an agent, for its ID. */
		nameOf?: (agent: string) => string;
	},
) {
	const commit = (id: string) => client.get(`/git/commits/${id}`, commitSchema);

	async function find(branch: string) {
		const head = encodeURIComponent(`${client.owner}:${branch}`);
		const found = await client.list(
			`/pulls?head=${head}&state=all`,
			listedSchema,
		);
		// Somebody can open another one from the same branch.
		const own = found.filter(
			(pull) => pull.user?.login === self && pull.base.ref === baseBranch,
		);
		return own.sort((a, b) => b.number - a.number)[0];
	}
	type Listed = Awaited<ReturnType<typeof find>>;

	/** The commit a run made, looking below what others added since. */
	async function publishedCommit(branch: string, pull: Listed, runId: string) {
		// The pull request remembers its last commit when the branch is gone.
		let id = (await readRef(client, `heads/${branch}`)) ?? pull?.head.sha;
		for (let depth = 0; id !== undefined && depth < 20; depth++) {
			const found = await commit(id);
			if (runOf(found) === runId) return found;
			id = found.parents[0]?.sha;
		}
		return undefined;
	}

	/** The words of the pull request come from its commit, so any run can add it. */
	async function openPullRequest(
		branch: string,
		{ message }: Commit,
		{ authorizedBy, authorizedVia }: Subject,
	) {
		const [title = "", ...rest] = message.split("\n");
		const agent = readTrailer(
			rest.find((line) => line.startsWith(agentTrailer)),
			agentTrailer,
		);
		const ticket = ticketOfBranch(branch);
		const words = rest
			.filter(
				(line) =>
					line !== ticketTrailer(ticket) &&
					!line.startsWith(agentTrailer) &&
					!line.startsWith(runTrailer),
			)
			.join("\n")
			.trim();
		const approval =
			authorizedBy !== undefined && authorizedVia !== undefined
				? inert(
						` The latest approval of this work came from ${authorizedBy} through the App ${authorizedVia}.`,
					)
				: "";
		const body = [
			`Written by ${agent ? `the **${nameOf(agent)}** agent` : "an agent"} for ticket #${ticket}.${approval}`,
			...(words ? [words] : []),
			`---\n*${whoseWord}*`,
		].join("\n\n");
		try {
			const { number } = await client.send(
				"POST",
				"/pulls",
				{ title, body, head: branch, base: baseBranch },
				z.object({ number: z.number() }),
			);
			return number;
		} catch (error) {
			// Another attempt may have opened it, or the answer was lost.
			const existing =
				error instanceof GitHubError &&
				(error.kind === "invalid" || error.mayHaveSucceeded)
					? await find(branch)
					: undefined;
			if (existing) return existing.number;
			throw error;
		}
	}

	async function createCommit(change: Change, message: string) {
		const parent = await commit(change.merge ?? change.base);
		const tree = await Promise.all(
			change.files.map(async ({ path, mode, content }) => ({
				path,
				mode,
				type: "blob",
				sha: content
					? (
							await client.send(
								"POST",
								"/git/blobs",
								{ content: content.toString("base64"), encoding: "base64" },
								createdSchema,
							)
						).sha
					: null,
			})),
		);
		const created = await client.send(
			"POST",
			"/git/trees",
			{ base_tree: parent.tree.sha, tree },
			createdSchema,
		);
		if (created.sha !== change.tree)
			throw Error("The published tree differs from the one that was validated");
		return client.send(
			"POST",
			"/git/commits",
			{
				message,
				tree: created.sha,
				parents: [change.base, ...(change.merge ? [change.merge] : [])],
			},
			commitSchema,
		);
	}

	/** Adds the change to the branch, or finds that another attempt just did. */
	async function add(
		{ record, runId, agent, change, ...words }: Publication,
		branch: string,
		pull: Listed,
	) {
		if (pull?.merged_at) throw Error(`#${pull.number} was already merged`);
		if (record.head !== undefined && change.base !== record.head)
			throw Error(`The change does not start from ${record.head}`);
		if (!change.files.length) throw Error("The change is empty");
		const title = inert(words.title).replace(/\s+/g, " ").trim();
		if (!title) throw Error("The change has no title");
		const text = inert(words.description).trim().slice(0, 50_000);
		const next = await createCommit(
			change,
			[
				title.slice(0, 200),
				...(text ? [text] : []),
				`${ticketTrailer(record.ticket)}\n${agentTrailer}${agent}\n${runTrailer}${runId}`,
			].join("\n\n"),
		);
		// Only from the commit the run started from: others may have pushed.
		if (await moveRef(client, `heads/${branch}`, record.head, next.sha))
			return next;
		const other = await publishedCommit(branch, pull, runId);
		if (!other) throw Error(`${branch} has commits this run did not see`);
		return other;
	}

	/** The latest commit of the default branch, if it contains this one. */
	async function latestWith(commit: string) {
		const latest = await readRef(client, `heads/${baseBranch}`);
		if (latest === undefined) return undefined;
		const { merge_base_commit: common } = await client.get(
			`/compare/${commit}...${latest}`,
			comparisonSchema,
		);
		return common.sha === commit ? latest : undefined;
	}

	/** Finds out what became of a merge, from GitHub and not from an answer. */
	async function whatBecameOf({
		pullRequest,
		head,
	}: Pick<Merging, "pullRequest" | "head">): Promise<MergeResult> {
		try {
			const pull = await client.get(`/pulls/${pullRequest}`, pullSchema);
			if (pull.merged)
				return pull.merge_commit_sha
					? {
							kind: "merged",
							head: pull.head.sha,
							mergeCommit: pull.merge_commit_sha,
							mergedBy: pull.merged_by?.login,
						}
					: {
							kind: "unknown",
							why: "GitHub shows it as merged, but not with which commit",
						};
			// GitHub can show the branch before the pull request, or only that.
			return (await latestWith(head)) === undefined
				? { kind: "not-merged" }
				: {
						kind: "unknown",
						why: `its commit ${head} is on ${baseBranch}, but GitHub does not show the pull request as merged`,
					};
		} catch (error) {
			if (!(error instanceof GitHubError) || error.kind !== "not-found")
				throw error;
			return { kind: "unknown", why: "GitHub does not show it any more" };
		}
	}

	/** The latest commit of the default branch, if this one does not have it. */
	async function missing(head: string) {
		const latest = await readRef(client, `heads/${baseBranch}`);
		if (latest === undefined) return undefined;
		const { merge_base_commit: common } = await client.get(
			`/compare/${latest}...${head}`,
			comparisonSchema,
		);
		return common.sha === latest ? undefined : latest;
	}

	return {
		whatBecameOf,
		missing,

		async conflictsWith({ pullRequest, head }) {
			// GitHub works it out only once somebody asks.
			for (let attempt = 0; attempt < 4; attempt++) {
				if (attempt) await client.wait(1000 * 2 ** attempt);
				const pull = await client.get(`/pulls/${pullRequest}`, pullSchema);
				if (pull.head.sha !== head || pull.state !== "open") return undefined;
				if (typeof pull.mergeable === "boolean")
					return pull.mergeable ? undefined : missing(head);
			}
			return undefined;
		},

		/**
		 * The latest commit of the default branch, and whether the project's
		 * settings or its version of the factory changed since an earlier one.
		 */
		async target(since: string) {
			const latest = await readRef(client, `heads/${baseBranch}`);
			if (latest === undefined) throw Error(`There is no ${baseBranch}`);
			if (latest === since) return { latest, hasNewSettings: false };
			const { merge_base_commit: common, files = [] } = await client.get(
				`/compare/${since}...${latest}`,
				comparisonSchema,
			);
			const isAboutFactory = (path: string | undefined) =>
				path?.startsWith(".factory/") || path === workflowPath;
			return {
				latest,
				hasNewSettings:
					common.sha !== since ||
					files.length >= mostFiles ||
					files.some(
						({ filename, previous_filename: before }) =>
							isAboutFactory(filename) || isAboutFactory(before),
					),
			};
		},

		/** Why this is not what the factory opened for the ticket, if so. */
		async whyNotOwn(record: Subject, pullRequest: number) {
			const { user, head, base } = await client.get(
				`/pulls/${pullRequest}`,
				pullSchema,
			);
			const here = client.repository.toLowerCase();
			if (user?.login !== self) return "the factory did not open it";
			if (
				head.repo?.full_name.toLowerCase() !== here ||
				head.ref !== branchOf(record)
			)
				return "it is not from the branch of its ticket";
			return base.ref === baseBranch
				? undefined
				: `it goes into ${base.ref} and not into ${baseBranch}`;
		},

		/**
		 * Merges exactly this commit, with a merge commit. That one names both of
		 * the commits it was made from, so anybody can see later what was merged.
		 * Fails only if GitHub was not asked at all.
		 */
		async merge({ ticket, pullRequest, head }) {
			let why: string;
			try {
				const { sha: mergeCommit } = await client.send(
					"PUT",
					`/pulls/${pullRequest}/merge`,
					{
						sha: head,
						merge_method: mergeMethod,
						// Words of an agent or a stranger here could close a ticket.
						commit_title: `Merge pull request #${pullRequest} for ticket ${ticket}`,
						commit_message: ticketTrailer(ticket),
					},
					mergedSchema,
				);
				return { kind: "merged", head, mergeCommit, mergedBy: self };
			} catch (error) {
				if (error instanceof HeldBack) throw error;
				why = error instanceof Error ? error.message : String(error);
				if (error instanceof GitHubError && !error.mayHaveSucceeded) {
					// GitHub says so while it still works on the branch itself.
					const isPassing =
						["rate-limited", "unauthorized"].includes(error.kind) ||
						(error.kind !== "conflict" &&
							/try the merge again/i.test(error.answer ?? ""));
					return {
						kind: isPassing ? "unavailable" : "refused",
						why: error.answer || why,
					};
				}
			}
			// The answer got lost. It usually shows after a moment what happened.
			for (let attempt = 0; attempt < 4; attempt++) {
				await client.wait(1000 * 2 ** attempt);
				const found = await whatBecameOf({ pullRequest, head }).catch(() => {});
				if (found?.kind === "merged") return found;
			}
			return { kind: "unknown", why };
		},

		/**
		 * The branch for this ticket, if somebody else put commits on it. Work on
		 * the ticket could not be published there.
		 */
		async foreignBranch(record: Subject & Pick<TicketRecord, "head">) {
			const branch = branchOf(record);
			const found = await readRef(client, `heads/${branch}`);
			return found === undefined || found === record.head ? undefined : branch;
		},

		async publish(
			input: Publication,
		): Promise<{ pullRequest: number; head: string } | "refused"> {
			const { record, runId, change } = input;
			const branch = branchOf(record);
			const pull = await find(branch);
			const earlier = await publishedCommit(branch, pull, runId);
			const head =
				earlier ??
				(await add(input, branch, pull).catch((error) => {
					// What the default branch brings along can be the reason.
					if (change.merge && isAboutPermission(error)) return undefined;
					throw error;
				}));
			if (!head) return "refused";
			if (head.tree.sha !== change.tree || head.parents[0]?.sha !== change.base)
				throw Error(`${runId} already published another change`);
			if (pull?.merged_at) return { pullRequest: pull.number, head: head.sha };
			if (pull?.state === "closed")
				await client.send(
					"PATCH",
					`/pulls/${pull.number}`,
					{ state: "open" },
					z.unknown(),
				);
			return {
				pullRequest:
					pull?.number ?? (await openPullRequest(branch, head, record)),
				head: head.sha,
			};
		},

		async read(pullRequest: number) {
			const pull = await client.get(`/pulls/${pullRequest}`, pullSchema);
			return {
				title: pull.title,
				body: pull.body ?? "",
				head: pull.head.sha,
				open: pull.state === "open",
				mergeCommit:
					pull.merged && pull.merge_commit_sha
						? pull.merge_commit_sha
						: undefined,
				mergedBy: pull.merged_by?.login,
			};
		},

		...commenter(client, self),

		/** The ticket of a pull request, if the factory opened it. */
		async ticketOf(pullRequest: number) {
			const { head } = await client.get(`/pulls/${pullRequest}`, pullSchema);
			return ticketOfBranch(head.ref);
		},

		async haveSameFiles(one: string, other: string) {
			const [a, b] = await Promise.all(
				[one, other].map((commit) =>
					client.get(`/git/commits/${commit}`, commitSchema),
				),
			);
			return a?.tree.sha !== undefined && a.tree.sha === b?.tree.sha;
		},

		/** Whether a later commit has none of what a merge changed any more. */
		async isUndone(mergeCommit: string, later: string) {
			const files = async (id: string) => {
				const { tree } = await commit(id);
				const found = await client.get(
					`/git/trees/${tree.sha}?recursive=1`,
					treeSchema,
				);
				if (found.truncated)
					throw Error("The project has too many files to compare");
				return new Map(
					found.tree.map(({ path, sha, mode }) => [path, `${mode} ${sha}`]),
				);
			};
			const [parent] = (await commit(mergeCommit)).parents;
			if (!parent) return false;
			const [before, merged, now] = await Promise.all(
				[parent.sha, mergeCommit, later].map(files),
			);
			const changed = [
				...new Set([...(before?.keys() ?? []), ...(merged?.keys() ?? [])]),
			].filter((path) => before?.get(path) !== merged?.get(path));
			return (
				changed.length > 0 &&
				changed.every((path) => now?.get(path) === before?.get(path))
			);
		},

		latestWith,

		/**
		 * Merges a commit of the default branch into the branch of a ticket. GitHub
		 * makes the merge, so no file is chosen here. `refused` means that the App
		 * may not do it, as for a commit that changes workflow files.
		 */
		async bringUpToDate(
			record: Subject & Pick<TicketRecord, "head">,
			onto: string,
		): Promise<"updated" | "moved" | "conflict" | "refused"> {
			const branch = branchOf(record);
			if ((await readRef(client, `heads/${branch}`)) !== record.head)
				return "moved";
			try {
				await client.send(
					"POST",
					"/merges",
					{
						base: branch,
						head: onto,
						commit_message: `Merge ${baseBranch} into ${branch}\n\n${ticketTrailer(record.ticket)}`,
					},
					// GitHub answers without a body when there is nothing to merge.
					z.unknown(),
				);
				return "updated";
			} catch (error) {
				if (!(error instanceof GitHubError)) throw error;
				if (error.kind === "conflict") return "conflict";
				if (isRefused(error)) return "refused";
				throw error;
			}
		},

		/** What a commit changes, compared with where its branch started. */
		async difference(head: string) {
			const found = await client.get(
				`/compare/${encodeURIComponent(baseBranch)}...${head}`,
				comparisonSchema,
			);
			const files = found.files ?? [];
			return {
				against: found.merge_base_commit.sha,
				/** Both names of a renamed file. */
				paths: files.flatMap(({ filename, previous_filename: before }) =>
					before === undefined ? [filename] : [before, filename],
				),
				/** What the change leaves in place, unlike a file it removes. */
				kept: files
					.filter(({ status }) => status !== "removed")
					.map(({ filename }) => filename),
				/** GitHub counts no lines in a file that it takes for binary. */
				uncounted: files
					.filter(
						({ additions, deletions, status, sha }) =>
							additions + deletions === 0 &&
							status !== "renamed" &&
							sha !== emptyBlob,
					)
					.map(({ filename }) => filename),
				files: files.length,
				lines: files.reduce((sum, f) => sum + f.additions + f.deletions, 0),
				complete: files.length < mostFiles,
			};
		},

		async completePublication(record: Subject, runId: string) {
			const branch = branchOf(record);
			const pull = await find(branch);
			const found = await publishedCommit(branch, pull, runId);
			return (
				found && {
					pullRequest:
						pull?.number ?? (await openPullRequest(branch, found, record)),
					head: found.sha,
				}
			);
		},
	} satisfies PullRequests & PullRequestMerger & Record<string, unknown>;
}
