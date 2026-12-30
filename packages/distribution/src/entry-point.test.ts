import { expect, it } from "vitest";
import { parse, stringify } from "yaml";
import { parseProjectConfig } from "../../config/src/index.js";
import { assessEntryPoint, renderEntryPoint } from "./index.js";

const revision = "a".repeat(40);
const config = parseProjectConfig(
	"{credentials: {providerSecret: CLAUDE_KEY}, identities: {engineering: {appId: 11}, review: {appId: 22}}}",
);
const release = { repository: "acme/factory", entryPoint: 1 };
const rendered = renderEntryPoint({ release, revision });
const assess = (text: string) =>
	assessEntryPoint(text, { release, revision, config });

type Step = Record<string, unknown>;
type Job = { steps: Step[] } & Record<string, unknown>;
type Workflow = { jobs: Record<string, Job> } & Record<string, unknown>;
/** The generated workflow after somebody edited it. */
function edited(change: (workflow: Workflow) => void) {
	const workflow = parse(rendered) as Workflow;
	change(workflow);
	return stringify(workflow);
}
const trusted = (steps: Step[] = []) => ({
	environment: "factory-trusted",
	"runs-on": "ubuntu-latest",
	steps,
});
const factory = (key: string) => ({
	uses: `acme/factory/.github/actions/runtime@${revision}`,
	with: { revision, "entry-point": 1 },
	env: { [key]: `\${{ secrets.${key} }}` },
});

it("generates a thin entry point that passes its own rules", () => {
	expect(assess(rendered)).toEqual([]);
	expect(rendered.split("\n").length).toBeLessThan(60);
	expect(rendered).toContain(
		`acme/factory/.github/actions/runtime@${revision}`,
	);
	expect(renderEntryPoint({ release, revision })).toBe(rendered);
});

it("accepts jobs that keep each credential in its own environment", () => {
	expect(
		assess(
			edited(({ jobs }) => {
				jobs.publish = trusted([factory("FACTORY_ENGINEERING_KEY")]);
				jobs.agent = {
					...trusted([factory("CLAUDE_KEY")]),
					environment: { name: "factory-agents" },
				};
			}),
		),
	).toEqual([]);
});

it.each<[string, (workflow: Workflow) => void]>([
	[
		"not pinned to a commit",
		({ jobs }) => {
			jobs.verify?.steps.push({ uses: "actions/setup-node@v4" });
		},
	],
	[
		"runs code of the project",
		({ jobs }) => {
			jobs.verify?.steps.push({ uses: "./.github/actions/ours" });
		},
	],
	[
		"another factory revision",
		({ jobs }) => {
			jobs.verify?.steps.push({
				uses: `acme/factory/.github/actions/runtime@${"b".repeat(40)}`,
			});
		},
	],
	[
		"another factory revision",
		({ jobs }) => {
			const step = factory("X");
			jobs.verify?.steps.push({
				...step,
				env: {},
				with: { ...step.with, revision: "b".repeat(40) },
			});
		},
	],
	[
		"grants GitHub permissions",
		(workflow) => {
			workflow.permissions = { contents: "write" };
		},
	],
	[
		"grants GitHub permissions",
		(workflow) => {
			delete workflow.permissions;
		},
	],
	[
		"grants GitHub permissions",
		({ jobs }) => {
			jobs.verify = { ...(jobs.verify as Job), permissions: "write-all" };
		},
	],
	[
		"starts on pull_request",
		(workflow) => {
			workflow.on = ["pull_request"];
		},
	],
	[
		"starts on push",
		(workflow) => {
			workflow.on = { push: {} };
		},
	],
	[
		"runs commands beside the App keys",
		({ jobs }) => {
			jobs.publish = trusted([{ run: "npm test" }]);
		},
	],
	[
		"runs another action beside the App keys",
		({ jobs }) => {
			jobs.publish = trusted([{ uses: `someone/tool@${"c".repeat(40)}` }]);
		},
	],
	[
		"checks out another revision beside the App keys",
		({ jobs }) => {
			jobs.publish = trusted([
				{
					uses: `actions/checkout@${"c".repeat(40)}`,
					with: {
						"persist-credentials": false,
						ref: "$" + "{{ github.head_ref }}",
					},
				},
			]);
		},
	],
	[
		"FACTORY_REVIEW_KEY is used outside factory-trusted",
		({ jobs }) => {
			jobs.agent = {
				...trusted([factory("FACTORY_REVIEW_KEY")]),
				environment: "factory-agents",
			};
		},
	],
	[
		"CLAUDE_KEY is used outside factory-agents",
		({ jobs }) => {
			jobs.publish = trusted([factory("CLAUDE_KEY")]);
		},
	],
	[
		"CLAUDE_KEY is used outside factory-agents",
		(workflow) => {
			workflow.env = { KEY: "$" + "{{ secrets.CLAUDE_KEY }}" };
		},
	],
	[
		"GITHUB_TOKEN is used",
		({ jobs }) => {
			jobs.verify?.steps.push({
				run: "x",
				env: { T: "$" + "{{ github.token }}" },
			});
		},
	],
	[
		"reads secrets without naming them",
		({ jobs }) => {
			jobs.verify?.steps.push({
				run: "x",
				env: { ALL: "$" + "{{ toJSON(secrets) }}" },
			});
		},
	],
	[
		"reads secrets without naming them",
		({ jobs }) => {
			jobs.verify?.steps.push({
				run: "x",
				env: { ALL: "$" + "{{ secrets['CLAUDE_KEY'] }}" },
			});
		},
	],
	[
		"calls another workflow",
		({ jobs }) => {
			jobs.other = {
				uses: `a/b/.github/workflows/x.yml@${"c".repeat(40)}`,
				secrets: "inherit",
				steps: [],
			};
		},
	],
	[
		"leaves GitHub credentials on disk",
		({ jobs }) => {
			jobs.verify?.steps.push({ uses: `actions/checkout@${"c".repeat(40)}` });
		},
	],
	[
		"runs on a machine that may be shared",
		({ jobs }) => {
			jobs.publish = { ...trusted(), "runs-on": "self-hosted" };
		},
	],
])("reports an entry point that %s", (problem, change) => {
	expect(assess(edited(change)).join("\n")).toContain(problem);
});

it("reports text that is no workflow", () => {
	for (const text of ["", "[", "jobs: 3", "on: push"])
		expect(assess(text)).toEqual(["It is not a valid workflow"]);
});
