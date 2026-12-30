import { z } from "zod";
import type {
	Snapshot,
	StateStore,
} from "../../../packages/claims/src/ports.js";
import type { GitHubClient } from "./client.js";
import { createdSchema, moveRef, readRef, sha } from "./git.js";

const commitSchema = z.object({ tree: z.object({ sha }) });
const treeSchema = z.object({
	truncated: z.literal(false),
	tree: z.array(z.object({ path: z.string(), type: z.string(), sha })),
});
const blobSchema = z.object({
	encoding: z.literal("base64"),
	content: z.string(),
});

/** Outside `refs/heads`, so it is no branch and starts no workflow. */
const name = "factory/state";

/**
 * Keeps the factory's records as files on a Git reference of their own. A save
 * is a commit on top of the version it was based on. GitHub refuses to move a
 * reference to a commit that does not contain the current one, so when two
 * writers start from the same version, only one succeeds.
 */
export function stateStore(client: GitHubClient): StateStore {
	const treeOf = async (version: string) =>
		(await client.get(`/git/commits/${version}`, commitSchema)).tree.sha;

	return {
		async snapshot(): Promise<Snapshot> {
			const version = await readRef(client, name);
			if (version === undefined)
				return { version, paths: [], read: async () => undefined };
			const { tree } = await client.get(
				`/git/trees/${await treeOf(version)}?recursive=1`,
				treeSchema,
			);
			const files = new Map(
				tree.flatMap((e) => (e.type === "blob" ? [[e.path, e.sha]] : [])),
			);
			const parsed = new Map<string, Promise<unknown>>();
			const fetchFile = async (file: string): Promise<unknown> => {
				const blob = await client.get(`/git/blobs/${file}`, blobSchema);
				return JSON.parse(Buffer.from(blob.content, "base64").toString("utf8"));
			};
			return {
				version,
				paths: [...files.keys()],
				async read(path) {
					const file = files.get(path);
					if (file === undefined) return undefined;
					const known = parsed.get(file) ?? fetchFile(file);
					parsed.set(file, known);
					return known;
				},
			};
		},

		async commit({ version }, changes, message) {
			const tree = await client.send(
				"POST",
				"/git/trees",
				{
					...(version && { base_tree: await treeOf(version) }),
					tree: Object.entries(changes).map(([path, value]) => ({
						path,
						mode: "100644",
						type: "blob",
						content: `${JSON.stringify(value, undefined, "\t")}\n`,
					})),
				},
				createdSchema,
			);
			const { sha: next } = await client.send(
				"POST",
				"/git/commits",
				{ message, tree: tree.sha, parents: version ? [version] : [] },
				createdSchema,
			);
			return moveRef(client, name, version, next);
		},
	};
}
