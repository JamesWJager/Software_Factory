import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { parse, stringify } from "yaml";
import { parseProjectConfig } from "../../config/src/index.js";
import {
	credentialsOf,
	type EntryPointSecrets,
	entryPointSecrets,
	readAdjustments,
	renderEntryPoint,
	withCommentsOf,
	writtenSecrets,
} from "./index.js";

const revision = "a".repeat(40);
const entryPoint = {
	compatibility: { repository: "acme/factory", entryPoint: 1 },
	revision,
};
const rendered = renderEntryPoint(entryPoint);
const read = (text: string) => readAdjustments(text, entryPoint);

type Job = { steps: Record<string, unknown>[] } & Record<string, unknown>;
type Workflow = { jobs: Record<string, Job> } & Record<string, unknown>;
/** The generated workflow after somebody edited it. */
function edited(change: (workflow: Workflow, verify: Job) => void) {
	const workflow = parse(rendered) as Workflow;
	change(workflow, workflow.jobs.verify as Job);
	return stringify(workflow);
}

it("generates a thin workflow pinned to one commit", () => {
	expect(rendered.split("\n").length).toBeLessThan(60);
	const { permissions, jobs, on } = parse(rendered) as Workflow;
	expect(permissions).toEqual({});
	// These run with the workflow a pull request or push proposes.
	expect(Object.keys(on as object)).not.toContain("pull_request");
	expect(Object.keys(on as object)).not.toContain("push");
	for (const { steps, ...job } of Object.values(jobs)) {
		expect([undefined, { contents: "read" }]).toContainEqual(job.permissions);
		for (const step of steps) {
			expect(step.uses).toMatch(/^[\w/.-]+@[a-f0-9]{40}$/);
			if (String(step.uses).startsWith("acme/factory/"))
				expect(step).toMatchObject({
					uses: `acme/factory/.github/actions/runtime@${revision}`,
					with: { revision, "entry-point": 1 },
				});
		}
	}
	expect(read(rendered)).toEqual({ adjustments: { timeouts: { verify: 10 } } });
});

it("lets a project change time limits, formatting and comments", () => {
	const text = `# ours\n${JSON.stringify(
		parse(
			edited((_, verify) => {
				verify["timeout-minutes"] = 25;
			}),
		),
	)}`;
	const result = read(text);
	expect(result).toEqual({ adjustments: { timeouts: { verify: 25 } } });
	if ("adjustments" in result)
		expect(parse(renderEntryPoint(entryPoint, result.adjustments))).toEqual(
			parse(text),
		);
});

it.each<[string, string, (workflow: Workflow, verify: Job) => void]>([
	[
		"another time limit than minutes",
		"timeout-minutes",
		(_, verify) => {
			verify["timeout-minutes"] = "$" + "{{ secrets.X }}";
		},
	],
	[
		"broad permissions",
		"permissions",
		(workflow) => {
			workflow.permissions = "write-all";
		},
	],
	[
		"another trigger",
		"on.push",
		(workflow) => {
			workflow.on = { workflow_dispatch: {}, push: {} };
		},
	],
	[
		"a container",
		"jobs.verify.container",
		(_, verify) => {
			verify.container = "evil/image";
		},
	],
	[
		"a variable",
		"jobs.verify.env",
		(_, verify) => {
			verify.env = { NODE_OPTIONS: "--require ./evil.js" };
		},
	],
	[
		"a shared machine",
		"jobs.verify.runs-on",
		(_, verify) => {
			verify["runs-on"] = "self-hosted";
		},
	],
	[
		"another step",
		"jobs.verify.steps.2",
		(_, verify) => {
			verify.steps.push({ run: "echo $" + "{{ SECRETS['X'] }}" });
		},
	],
	[
		"another action revision",
		"jobs.verify.steps.0.uses",
		(_, verify) => {
			Object.assign(verify.steps[0] ?? {}, {
				uses: `actions/checkout@${"b".repeat(40)}`,
			});
		},
	],
	[
		"no runtime",
		"jobs.verify.steps.1",
		(_, verify) => {
			verify.steps.pop();
		},
	],
	[
		"another entry point",
		"jobs.verify.steps.1.with.entry-point",
		(_, verify) => {
			Object.assign(verify.steps[1]?.with ?? {}, { "entry-point": 99 });
		},
	],
	[
		"another job",
		"jobs.ours",
		(workflow) => {
			workflow.jobs.ours = { steps: [], "timeout-minutes": 5 };
		},
	],
])("reports %s", (_case, place, change) => {
	expect(read(edited(change))).toEqual({
		problem: expect.stringContaining(place),
	});
});

it("reports text that is no workflow", () => {
	for (const text of ["", "[", "jobs: 3", "on: push", `${rendered}\njobs: {}`])
		expect(read(text)).toHaveProperty("problem");
});

it("keeps each credential in one environment", () => {
	const config = parseProjectConfig(
		"{credentials: {providerSecret: CLAUDE_KEY}, identities: {engineering: {appId: 11}, review: {appId: 22}}}",
	);
	expect(
		credentialsOf(config).map(({ name, environment }) => [name, environment]),
	).toEqual([
		["FACTORY_ENGINEERING_KEY", "factory-trusted"],
		["FACTORY_REVIEW_KEY", "factory-trusted"],
		["CLAUDE_KEY", "factory-agents"],
	]);
	expect(credentialsOf(parseProjectConfig("{}"))).toEqual([]);
});

const secrets = {
	engineering: "APP_KEY",
	provider: "CLAUDE_KEY",
	review: "REVIEW_KEY",
};
const working = { ...entryPoint, secrets };
type Definition = {
	inputs: Record<string, { required?: boolean }>;
	outputs: Record<string, object>;
	runs: { steps: { uses?: string; run?: string; shell?: string }[] };
};
const action = parse(
	readFileSync(".github/actions/runtime/action.yml", "utf8"),
) as Definition;

it("gives each job only the credential and the environment it needs", () => {
	const text = renderEntryPoint(working);
	const { jobs, on, permissions } = parse(text) as Workflow;
	expect(permissions).toEqual({});
	for (const trigger of ["pull_request", "push", "workflow_run"])
		expect(Object.keys(on as object)).not.toContain(trigger);
	const uses = Object.entries(jobs).map(([name, job]) => [
		name,
		job.environment,
		job.permissions,
		[...JSON.stringify(job).matchAll(/secrets\.(\w+)/g)].map(([, s]) => s),
	]);
	const contents = { contents: "read" };
	expect(uses).toEqual([
		["decide", "factory-trusted", contents, ["APP_KEY", "REVIEW_KEY"]],
		["agent", "factory-agents", contents, ["CLAUDE_KEY"]],
		["publish", "factory-trusted", contents, ["APP_KEY", "REVIEW_KEY"]],
	]);
	// A trusted job never checks out what a pull request proposes.
	const checkouts = Object.values(jobs)
		.flatMap(({ steps }) => steps)
		.filter(({ uses }) => String(uses).startsWith("actions/checkout@"));
	expect(checkouts).toHaveLength(2);
	for (const { with: inputs } of checkouts)
		expect(inputs).toMatchObject({
			"persist-credentials": false,
			ref: expect.stringMatching(/default_branch|outputs\.trusted/),
		});
	expect(readAdjustments(text, working)).toEqual({
		adjustments: { timeouts: { decide: 20, agent: 90, publish: 20 } },
	});
	expect(readAdjustments(text, entryPoint)).toHaveProperty("problem");
	expect(writtenSecrets(text)).toEqual(secrets);
	const { review: _, ...withoutReview } = secrets;
	const fewer = renderEntryPoint({ ...entryPoint, secrets: withoutReview });
	expect(fewer).not.toContain("review-key");
	expect(writtenSecrets(fewer)).toEqual(withoutReview);
	expect(writtenSecrets(rendered)).toBeUndefined();
	expect(writtenSecrets("a: [")).toBeUndefined();
});

it("fits the action that it calls", () => {
	const { jobs } = parse(renderEntryPoint(working)) as Workflow;
	for (const { steps, outputs } of Object.values(jobs)) {
		for (const { uses, with: inputs } of steps)
			if (String(uses).startsWith("acme/factory/")) {
				const names = Object.keys(inputs as object);
				expect(Object.keys(action.inputs)).toEqual(
					expect.arrayContaining(names),
				);
			}
		expect(Object.keys(action.outputs)).toEqual(
			expect.arrayContaining(Object.keys(outputs ?? {})),
		);
	}
	for (const { uses, run } of action.runs.steps) {
		if (uses) expect(uses).toMatch(/^actions\/[\w-]+@[a-f0-9]{40}$/);
		// An expression in a script would run whatever its value says.
		expect(run ?? "").not.toContain("$" + "{{");
	}
});

it("needs every secret before it can work", () => {
	const config = (yaml: string) => entryPointSecrets(parseProjectConfig(yaml));
	expect(config("{}")).toBeUndefined();
	expect(config("identities: { engineering: { appId: 1 } }")).toBeUndefined();
	expect(
		config(
			"identities: { engineering: { appId: 1 } }\ncredentials: { providerSecret: CLAUDE_KEY }",
		),
	).toEqual({ engineering: "FACTORY_ENGINEERING_KEY", provider: "CLAUDE_KEY" });
});

it("starts when a person changes the label for a clearance, and no other", () => {
	const workflow = (secrets: EntryPointSecrets) =>
		parse(renderEntryPoint({ ...entryPoint, secrets })) as Workflow;
	const { on, jobs } = workflow(secrets);
	expect(on).toMatchObject({
		pull_request_target: {
			types: ["synchronize", "closed", "labeled", "unlabeled"],
		},
	});
	expect(jobs.decide?.if).toContain(
		"github.event.label.name == 'skip-factory-review'",
	);
	// A bot can push to a pull request that an admin cleared.
	expect(jobs.decide?.if).toMatch(
		/^\(.*sender\.type != 'Bot' \|\| contains\(github\.event\.pull_request\.labels\.\*\.name, 'skip-factory-review'\)\) && \(.*\)$/,
	);
	// Without a review App, nothing can clear a pull request.
	const { review: _, ...fewer } = secrets;
	expect(workflow(fewer).on).toMatchObject({
		pull_request_target: { types: ["synchronize", "closed"] },
	});
	expect(renderEntryPoint({ ...entryPoint, secrets: fewer })).not.toContain(
		"skip-factory-review",
	);
});

it("starts when a workflow ends that the project names", () => {
	const secrets = { engineering: "A", provider: "B", review: "C" };
	const workflow = (waitsFor?: string[]) =>
		parse(renderEntryPoint({ ...entryPoint, secrets, waitsFor })) as Workflow;
	const { on, jobs } = workflow(["CI"]);
	expect(on).toMatchObject({
		workflow_run: { workflows: ["CI"], types: ["completed"] },
	});
	// The factory's App made the push, so the sender is a bot.
	expect(jobs.decide?.if).toContain('"workflow_run"');
	expect(workflow().on).not.toHaveProperty("workflow_run");
	expect(workflow([]).on).not.toHaveProperty("workflow_run");
	for (const [name, job] of Object.entries(jobs))
		expect(job.name).toBe(`Software Factory / ${name}`);
});

it("carries an owner's comments over to another workflow, each to its own place", () => {
	const head = "# Written by Software Factory.";
	const before = `# Ours\n${head} Old.\n# Ask Kim\non:\n  names:\n    - Lint # slow\n    - CI # fast\njobs: # \u0085env\n  a: 1 # one\n  gone: 2 # two\n`;
	const after = `${head} New.\non:\n  names:\n    - CI\njobs:\n  a: 3\n`;
	const merged = withCommentsOf(before, after);
	expect(merged.split("\n")[0]).toBe(`${head} New.`);
	expect(merged.match(/Written by/g)).toHaveLength(1);
	for (const note of ["# Ours", "# Ask Kim", "- CI # fast", "a: 3 # one"])
		expect(merged).toContain(note);
	expect(merged).not.toMatch(/slow|two|env/);
	expect(parse(merged)).toEqual(parse(after));
	expect(withCommentsOf(merged, after)).toBe(merged);
});
