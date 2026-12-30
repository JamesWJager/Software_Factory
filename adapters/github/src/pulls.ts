import { z } from "zod";
import type { PullRequests } from "../../../packages/claims/src/index.js";
import type { Change } from "../../../packages/contracts/src/index.js";
import type { TicketRecord } from "../../../packages/lifecycle/src/index.js";
import type { GitHubClient } from "./client.js";
import { GitHubError } from "./http.js";
import { inert } from "./text.js";

const sha = z.string().regex(/^[a-f0-9]{40}$/);
const createdSchema = z.object({ sha });
const refSchema = z.object({ object: z.object({ sha }) });
const commitSchema = z.object({
	sha,
	message: z.string(),
	tree: z.object({ sha }),
	parents: z.array(z.object({ sha })),
});
type Commit = z.infer<typeof commitSchema>;
const pullSchema = z.object({
	number: z.number(),
	state: z.enum(["open", "closed"]),
	merged: z.boolean(),
	merge_commit_sha: sha.nullish(),
	head: z.object({ sha }),
});
const listedSchema = z.object({
	number: z.number(),
	state: z.enum(["open", "closed"]),
	merged_at: z.string().nullable(),
	base: z.object({ ref: z.string() }),
	user: z.object({ login: z.string() }).nullable(),
});

type Subject = Pick<TicketRecord, "ticket" | "pastMerges">;
/** One branch per ticket, and another for a fix after each merge. */
function branchOf({ ticket, pastMerges = [] }: Subject) {
	const round = pastMerges.length + 1;
	return `factory/ticket-${ticket}${round > 1 ? `-${round}` : ""}`;
}

const trailer = "Factory-Run: ";
/** The run that made a commit. Its text cannot contain such a line itself. */
const runOf = ({ message }: Commit) => {
	const last = message.trimEnd().split("\n").at(-1) ?? "";
	return last.startsWith(trailer) ? last.slice(trailer.length) : undefined;
};

/**
 * Publishes changes as pull requests. Everything a repeated attempt needs to
 * know is on GitHub: the commit names its run, and the branch names its ticket.
 * `self` is the login of the App whose token the client uses.
 */
export function pullRequests(
	client: GitHubClient,
	{ self, baseBranch }: { self: string; baseBranch: string },
) {
	const owner = client.repository.split("/")[0];
	const tip = (branch: string) =>
		client.get(`/git/ref/heads/${branch}`, refSchema).then(
			({ object }) => object.sha,
			(error) => {
				if (error instanceof GitHubError && error.kind === "not-found")
					return undefined;
				throw error;
			},
		);
	const commit = (id: string) => client.get(`/git/commits/${id}`, commitSchema);

	async function find(branch: string) {
		const head = encodeURIComponent(`${owner}:${branch}`);
		const found = await client.list(
			`/pulls?head=${head}&state=all`,
			listedSchema,
		);
		const [pull] = found.sort((a, b) => b.number - a.number);
		if (!pull) return undefined;
		if (pull.user?.login !== self || pull.base.ref !== baseBranch)
			throw Error(
				`#${pull.number} was opened by someone else or for another branch`,
			);
		return pull;
	}

	/** The words of the pull request come from its commit, so any run can add it. */
	async function openPullRequest(branch: string, { message }: Commit) {
		const [title = "", ...rest] = message.split("\n");
		const body = rest
			.filter((line) => !line.startsWith(trailer))
			.join("\n")
			.trim();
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
		const parent = await commit(change.base);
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
			{ message, tree: created.sha, parents: [change.base] },
			commitSchema,
		);
	}

	/** Moves the branch only from the commit it is expected to be at. */
	async function push(
		branch: string,
		previous: string | undefined,
		next: string,
	) {
		try {
			if (previous === undefined)
				await client.send(
					"POST",
					"/git/refs",
					{ ref: `refs/heads/${branch}`, sha: next },
					z.unknown(),
				);
			else
				await client.send(
					"PATCH",
					`/git/refs/heads/${branch}`,
					{ sha: next, force: false },
					z.unknown(),
				);
		} catch (error) {
			if (!(error instanceof GitHubError) || (await tip(branch)) !== next)
				throw error;
		}
	}

	return {
		async publish(input: {
			record: Subject & Pick<TicketRecord, "head">;
			runId: string;
			change: Change;
			title: string;
			description: string;
		}): Promise<{ pullRequest: number; head: string }> {
			const { record, runId, change } = input;
			const branch = branchOf(record);
			if (record.head !== undefined && change.base !== record.head)
				throw Error(`The change does not start from ${record.head}`);
			if (!change.files.length) throw Error("The change is empty");
			const pull = await find(branch);
			if (pull?.merged_at) throw Error(`#${pull.number} was already merged`);

			const current = await tip(branch);
			const latest = current ? await commit(current) : undefined;
			let head: Commit;
			if (
				latest &&
				runOf(latest) === runId &&
				latest.tree.sha === change.tree &&
				latest.parents[0]?.sha === change.base
			)
				head = latest;
			else {
				if (current !== record.head)
					throw Error(`${branch} has commits this run did not see`);
				const title = inert(input.title).replace(/\s+/g, " ").trim();
				if (!title) throw Error("The change has no title");
				const text = inert(input.description).trim().slice(0, 50_000);
				head = await createCommit(
					change,
					[
						title.slice(0, 200),
						...(text ? [text] : []),
						`Refs #${record.ticket}\n${trailer}${runId}`,
					].join("\n\n"),
				);
				await push(branch, current, head.sha);
			}
			if (pull?.state === "closed")
				await client.send(
					"PATCH",
					`/pulls/${pull.number}`,
					{ state: "open" },
					z.unknown(),
				);
			return {
				pullRequest: pull?.number ?? (await openPullRequest(branch, head)),
				head: head.sha,
			};
		},

		async read(pullRequest: number) {
			const pull = await client.get(`/pulls/${pullRequest}`, pullSchema);
			return {
				head: pull.head.sha,
				open: pull.state === "open",
				mergeCommit:
					pull.merged && pull.merge_commit_sha
						? pull.merge_commit_sha
						: undefined,
			};
		},

		async publishedBy(record: Subject, runId: string) {
			const branch = branchOf(record);
			let id = await tip(branch);
			// Somebody may have added commits on top since.
			for (let depth = 0; id !== undefined && depth < 20; depth++) {
				const found = await commit(id);
				if (runOf(found) === runId) {
					const pull = await find(branch);
					return {
						pullRequest: pull?.number ?? (await openPullRequest(branch, found)),
						head: found.sha,
					};
				}
				id = found.parents[0]?.sha;
			}
			return undefined;
		},
	} satisfies PullRequests & Record<string, unknown>;
}
