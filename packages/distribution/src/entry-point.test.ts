import { expect, it } from "vitest";
import { parse, stringify } from "yaml";
import { parseProjectConfig } from "../../config/src/index.js";
import { credentialsOf, readAdjustments, renderEntryPoint } from "./index.js";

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
