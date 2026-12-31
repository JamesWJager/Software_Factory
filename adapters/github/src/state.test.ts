import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, it } from "vitest";
import { FakeGitHub } from "../../../tests/support/fake-github.js";
import { blobSha, treeSha } from "../../../tests/support/git-objects.js";
import { createClient } from "./client.js";
import { stateStore } from "./state.js";

function setup() {
	const github = new FakeGitHub();
	const store = stateStore(
		createClient({
			transport: github.transport,
			repository: "acme/shop",
			wait: async () => {},
		}),
	);
	return { github, store };
}
const ref = "refs/factory/state";

it("saves several documents together and keeps their history", async () => {
	const { github, store } = setup();
	const empty = await store.snapshot();
	expect(empty.paths).toEqual([]);
	expect(await empty.read("ledger.json")).toBeUndefined();
	const first = { "tickets/7.json": { n: "é" }, "ledger.json": [1] };
	expect(await store.commit(empty, first, "Claim #7")).toBe(true);
	const base = await store.snapshot();
	expect(await store.commit(base, { "ledger.json": [2] }, "Settle")).toBe(true);

	const now = await store.snapshot();
	expect(now.paths).toEqual(["tickets/7.json", "ledger.json"]);
	expect(await now.read("tickets/7.json")).toEqual({ n: "é" });
	expect(await now.read("ledger.json")).toEqual([2]);
	expect(await base.read("ledger.json")).toEqual([1]);
	expect([...github.refs.keys()]).toEqual([ref]);
	const last = github.commits.get(github.refs.get(ref) ?? "");
	expect(last).toMatchObject({ message: "Settle", parents: [base.version] });
});

it("lets exactly one of many simultaneous writers win", async () => {
	const { store } = setup();
	for (const round of [1, 2]) {
		const base = await store.snapshot();
		const wins = await Promise.all(
			Array.from({ length: 10 }, (_, i) =>
				store.commit(base, { "a.json": [round, i] }, `Writer ${i}`),
			),
		);
		expect(wins.filter(Boolean)).toHaveLength(1);
		const saved = await (await store.snapshot()).read("a.json");
		expect(saved).toEqual([round, wins.indexOf(true)]);
	}
});

it("names the version a save replaces, so that GitHub compares both", async () => {
	const { github, store } = setup();
	const empty = await store.snapshot();
	await store.commit(empty, { "a.json": 1 }, "One");
	const base = await store.snapshot();
	await store.commit(base, { "a.json": 2 }, "Two");
	const updates = github.requests.flatMap(({ path, body }) =>
		path === "/graphql"
			? (
					body as {
						variables: { input: { refUpdates: { beforeOid: string }[] } };
					}
				).variables.input.refUpdates
			: [],
	);
	expect(updates).toMatchObject([
		{ name: ref, beforeOid: "0".repeat(40), afterOid: base.version },
		{ name: ref, beforeOid: base.version, force: false },
	]);
});

it("starts over when GitHub shows the other writer's save only later", async () => {
	const { github, store } = setup();
	await store.commit(await store.snapshot(), { "a.json": 1 }, "One");
	const base = await store.snapshot();
	await store.commit(base, { "a.json": 2 }, "Two");
	const old = {
		status: 200,
		headers: {},
		body: { object: { sha: base.version } },
	};
	const pass = () => undefined;
	// The commit takes three requests before the reference is refused and read.
	github.failures.push(
		pass,
		pass,
		pass,
		pass,
		() => old,
		() => old,
	);
	expect(await store.commit(base, { "a.json": 3 }, "Three")).toBe(false);
	expect(await (await store.snapshot()).read("a.json")).toBe(2);
});

it("recognizes its own write when only the answer was lost", async () => {
	const { github, store } = setup();
	github.loseAnswerTo("POST", "/graphql");
	const empty = await store.snapshot();
	expect(await store.commit(empty, { "a.json": 1 }, "One")).toBe(true);
	github.loseAnswerTo("POST", "/graphql");
	const base = await store.snapshot();
	expect(await store.commit(base, { "a.json": 2 }, "Two")).toBe(true);
	expect(await (await store.snapshot()).read("a.json")).toBe(2);
});

it("reports a write that did not arrive instead of claiming success", async () => {
	const { github, store } = setup();
	const empty = await store.snapshot();
	github.breakNext("POST", "/graphql");
	await expect(
		store.commit(empty, { "a.json": 1 }, "One"),
	).rejects.toMatchObject({ kind: "unavailable" });
	expect(github.refs.size).toBe(0);
});

it("uses a fake that names objects the way Git does", () => {
	const directory = mkdtempSync(join(tmpdir(), "factory-git-"));
	try {
		const git = (...args: string[]) =>
			execFileSync("git", args, { cwd: directory, encoding: "utf8" }).trim();
		git("init", "-q");
		const files = ["a/b/x.txt", "a/y.txt", "a-c/z.txt", "a.txt"];
		for (const file of files) {
			mkdirSync(join(directory, dirname(file)), { recursive: true });
			writeFileSync(join(directory, file), file);
		}
		git("add", ".");
		const entries = files.map(
			(file) => [file, { mode: "100644", sha: blobSha(file) }] as const,
		);
		expect(treeSha(new Map(entries))).toBe(git("write-tree"));
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});
