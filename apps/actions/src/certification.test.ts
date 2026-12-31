import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { loadProjectConfig } from "../../../packages/config/src/index.js";
import {
	configPath,
	planInstallation,
	planRemoval,
	removeInstallation,
} from "../../../packages/installation/src/index.js";
import {
	factoryRevision,
	factoryRoot,
	finding,
	reviewed,
	setup,
	ticket,
	usage,
	write,
} from "../../../tests/support/factory-world.js";

// It starts many Git processes, which take longer on a busy machine.
vi.setConfig({ testTimeout: 60_000 });

/** A run that leaves this value, in a file that people have to approve. */
const sets = (value: number, title: string, aiCost = 0.1) => ({
	edit: { "src/auth.ts": `export const a = ${value};\n` },
	output: { status: "completed", title, description: `It is ${value}.` },
	usage: { ...usage, aiCost },
});
const corrects = (value: number) => {
	const { output, ...step } = sets(value, "Correct a");
	return { ...step, output: { ...output, disputes: [] } };
};
const reviewers = 2;
const everyone = (...findings: object[]) => [
	reviewed(...findings),
	...Array.from({ length: reviewers - 1 }, () => reviewed()),
];

/** The path of docs/certification.md, with stand-ins for GitHub and Claude. */
it("rehearses the certification of a release", async () => {
	const world = setup(
		[
			{ fail: "crash" },
			sets(2, "Raise a"),
			corrects(3),
			...everyone({ ...finding, path: "src/auth.ts" }),
			corrects(4),
			...everyone(),
			sets(5, "Raise a again", 9),
		],
		{ autonomyLevel: 3 },
	);
	const { checkout: projectRoot, github, tell, labels } = world;
	const eligibility = () => world.checks("merge-eligibility").at(-1);

	// Installing again changes nothing.
	const input = {
		factoryRoot,
		factoryRevision,
		projectRoot,
		choices: loadProjectConfig(join(projectRoot, configPath)),
	};
	const actions = planInstallation(input).files.map(({ action }) => action);
	expect(new Set(actions)).toEqual(new Set(["unchanged"]));

	// Nobody authorized this one.
	github.addIssue(8, ticket);
	await tell("schedule");
	await world.settle();
	expect(world.given).toEqual([]);

	// The first run crashes, and the next one delivers a change.
	github.addIssue(7, ticket);
	await world.run(world.authorize());
	await world.settle("in-review");
	expect(world.given).toHaveLength(2);
	const [pull] = [...github.pulls.values()];
	const head = () => github.branch("factory/ticket-7") ?? "";

	// A check fails on it, and then a reviewer finds something.
	const [first] = [head()];
	github.checksOf = (sha) => [
		{ name: "ci", conclusion: sha === first ? "failure" : "success" },
	];
	await world.settle();
	expect(labels()).toEqual(["needs-approval"]);
	expect(world.given.map((run) => run.split(" ")[1])).toEqual([
		"implement",
		"implement",
		"rework",
		...Array(reviewers).fill("review"),
		"rework",
		...Array(reviewers).fill("review"),
	]);
	expect(github.pulls.size).toBe(1);

	// The same events again have no second effect.
	const before = JSON.stringify([
		...github.comments,
		...github.reviews,
		github.checkRuns,
	]);
	const runs = world.given.length;
	for (let i = 0; i < 2; i++) await tell("workflow_dispatch");
	await world.settle();
	expect(world.given).toHaveLength(runs);
	expect(
		JSON.stringify([...github.comments, ...github.reviews, github.checkRuns]),
	).toBe(before);

	// A person approves this commit and merges it.
	expect(eligibility()?.conclusion).toBe("action_required");
	github.reviews.set(pull?.number ?? 0, [
		...(github.reviews.get(pull?.number ?? 0) ?? []),
		{
			state: "APPROVED",
			commit_id: head(),
			body: "",
			event: "",
			user: { login: "owner", type: "User" },
		},
	]);
	await tell("schedule");
	expect(eligibility()).toMatchObject({
		conclusion: "success",
		head_sha: head(),
	});
	const { tree } = github.commits.get(head()) ?? { tree: "" };
	const merge = github.addCommit(tree, [world.base, head()], "Merge");
	github.refs.set("refs/heads/main", merge.sha);
	Object.assign(pull ?? {}, {
		state: "closed",
		merged: true,
		merge_commit_sha: merge.sha,
		merged_by: { login: "owner" },
	});
	await tell("pull_request_target", {
		pull_request: { head: { ref: "factory/ticket-7" } },
	});
	await world.settle();
	expect(github.issues.get(7)).toMatchObject({
		state: "closed",
		state_reason: "completed",
	});

	// The records tell the whole story.
	const { entries } = github.recorded("audit/7.json");
	const people = entries.flatMap(({ event, by }: Record<string, string>) =>
		by ? [`${event} ${by}`] : [],
	);
	expect(people).toEqual(["triaged owner", "approved owner", "merged owner"]);
	expect(
		JSON.stringify(github.recorded("operations.json") ?? {}),
	).not.toContain("p1");

	// A run that costs more than its ticket may is the last one.
	const config = readFileSync(join(projectRoot, configPath), "utf8");
	write(
		projectRoot,
		configPath,
		config.replace(/maxAttempts: \d+/, "$&\n  maxCostPerTicket: 5"),
	);
	await world.run(world.authorize(8));
	await world.settle();
	expect(labels(8)).toEqual(["ready-for-human"]);
	expect(github.comments.get(8)?.at(-1)?.body).toContain("ticket-cost");
	expect(github.pulls.size).toBe(1);

	// Removing it keeps what people wrote.
	removeInstallation(projectRoot, planRemoval(projectRoot).digest);
	const isLeft = (path: string) => existsSync(join(projectRoot, path));
	expect(isLeft(configPath)).toBe(true);
	expect(isLeft("src/a.ts")).toBe(true);
	expect(isLeft(".github/workflows/software-factory.yml")).toBe(false);
	expect(isLeft(".factory/factory.lock")).toBe(false);
});
