import { expect, it } from "vitest";
import { parseProjectConfig } from "../../../packages/config/src/index.js";
import {
	planProvisioning,
	renderProvisioning,
} from "../../../packages/installation/src/index.js";
import { ticketStates } from "../../../packages/lifecycle/src/index.js";
import { FakeGitHub } from "../../../tests/support/fake-github.js";
import { createClient } from "./client.js";
import { provision, readResources } from "./provisioning.js";

const workflow = ".github/workflows/software-factory.yml";
function setup() {
	const github = new FakeGitHub();
	const client = createClient({
		transport: github.transport,
		repository: "acme/shop",
		wait: async () => {},
	});
	const config = parseProjectConfig(
		"{credentials: {providerSecret: CLAUDE_KEY}, identities: {engineering: {appId: 11}, review: {appId: 22}}}",
	);
	const preview = async () =>
		planProvisioning(config, await readResources(client));
	const run = async () =>
		provision({ client, config, approval: (await preview()).digest });
	const actions = (plan: Awaited<ReturnType<typeof preview>>) =>
		Object.fromEntries(
			plan.resources
				.filter((resource) => resource.kind !== "label")
				.map(({ kind, name, action }) => [`${kind} ${name}`, action]),
		);
	return { github, client, config, preview, run, actions };
}

it("previews without changing anything", async () => {
	const { github, preview, actions } = setup();
	expect(actions(await preview())).toEqual({
		"environment factory-trusted": "create",
		"environment factory-agents": "create",
		"ruleset Software Factory": "create",
		[`workflow ${workflow}`]: "manual",
		"secret FACTORY_ENGINEERING_KEY": "manual",
		"secret FACTORY_REVIEW_KEY": "manual",
		"secret CLAUDE_KEY": "manual",
	});
	expect(github.writes).toEqual([]);
});

it("applies the approved plan and then has nothing left to do", async () => {
	const { github, preview, run } = setup();
	const { plan, refused } = await run();
	expect(refused).toEqual([]);
	expect(github.labels.map((label) => label.name)).toEqual(
		Object.keys(ticketStates),
	);
	expect([...github.environments]).toEqual([
		["factory-trusted", { branches: ["main"], secrets: [] }],
		["factory-agents", { branches: ["main"], secrets: [] }],
	]);
	expect(github.rulesets).toMatchObject([
		{
			name: "Software Factory",
			target: "branch",
			// It would block every pull request before the factory works.
			enforcement: "disabled",
			conditions: { ref_name: { include: ["~DEFAULT_BRANCH"], exclude: [] } },
			rules: [
				{ type: "pull_request" },
				{
					type: "required_status_checks",
					parameters: {
						required_status_checks: [
							{ context: "Factory / merge-eligibility", integration_id: 22 },
						],
					},
				},
			],
		},
	]);
	expect(plan.resources.filter((r) => r.action === "create")).toEqual([]);
	const before = github.writes.length;
	expect((await preview()).digest).toBe(plan.digest);
	await run();
	expect(github.writes).toHaveLength(before);
});

it("changes nothing without approval of exactly this plan", async () => {
	const { github, client, config, preview } = setup();
	const { digest } = await preview();
	github.labels.push({ name: "blocked", description: "Ours" });
	await expect(provision({ client, config, approval: digest })).rejects.toThrow(
		"The plan changed since it was approved",
	);
	expect(github.writes).toEqual([]);
});

it("leaves settings that are already there alone", async () => {
	const { github, preview, run, actions } = setup();
	github.labels.push({ name: "Blocked", description: "Ours" });
	github.environments.set("factory-trusted", { branches: null, secrets: [] });
	github.environments.set("factory-agents", {
		branches: ["main", "release/*"],
		secrets: ["CLAUDE_KEY"],
	});
	const theirs = {
		id: 1,
		name: "Software Factory",
		target: "branch",
		enforcement: "active",
		conditions: {},
		rules: [{ type: "deletion" }],
	};
	github.rulesets.push(structuredClone(theirs), {
		...structuredClone(theirs),
		id: 2,
		name: "Ours",
	});
	const { resources } = await preview();
	const steps = resources.flatMap(({ name, step }) =>
		step ? [[name, step]] : [],
	);
	expect(Object.fromEntries(steps)).toMatchObject({
		"factory-trusted": expect.stringContaining("only the branch main"),
		"factory-agents": expect.stringContaining("only the branch main"),
		"Software Factory": expect.stringContaining("Factory / merge-eligibility"),
	});
	await run();
	expect(github.labels.find((l) => l.name === "Blocked")?.description).toBe(
		"Ours",
	);
	expect(github.environments.get("factory-trusted")?.branches).toBeNull();
	expect(github.rulesets[0]).toEqual(theirs);
	expect(actions(await preview())).toMatchObject({
		"secret CLAUDE_KEY": "unchanged",
		"secret FACTORY_REVIEW_KEY": "manual",
	});
});

it("reports what GitHub does not offer here as a manual step", async () => {
	const { github, run } = setup();
	const refuse = (message: string) => () => ({
		status: 403,
		headers: {},
		body: { message },
	});
	github.refuse("GET", "/rulesets", refuse("Upgrade to GitHub Pro"));
	github.refuse("PUT", "/environments/factory-trusted", refuse("Upgrade"));
	const { plan, refused } = await run();
	expect(refused).toEqual([
		{
			kind: "environment",
			name: "factory-trusted",
			reason: expect.stringContaining("403"),
		},
	]);
	expect(plan.resources.find((r) => r.kind === "ruleset")).toMatchObject({
		action: "manual",
		step: expect.stringContaining("does not offer rulesets"),
	});
	expect(github.environments.has("factory-agents")).toBe(true);
	expect(github.labels).toHaveLength(Object.keys(ticketStates).length);
});

it("finishes an interrupted run without duplicates", async () => {
	const { github, preview, run, actions } = setup();
	github.breakNext(
		"POST",
		"/environments/factory-trusted/deployment-branch-policies",
	);
	await expect(run()).rejects.toMatchObject({ kind: "unavailable" });
	expect(github.environments.get("factory-trusted")?.branches).toEqual([]);
	await run();
	expect(github.environments.get("factory-trusted")?.branches).toEqual([
		"main",
	]);
	expect(github.labels).toHaveLength(Object.keys(ticketStates).length);
	expect(actions(await preview())["environment factory-trusted"]).toBe(
		"unchanged",
	);
});

it("knows when the setup is complete", async () => {
	const { github, preview, run, actions } = setup();
	await run();
	github.workflows.push({ path: workflow, state: "active" });
	for (const [name, secrets] of [
		["factory-trusted", ["FACTORY_ENGINEERING_KEY", "FACTORY_REVIEW_KEY"]],
		["factory-agents", ["CLAUDE_KEY"]],
	] as const)
		github.environments.get(name)?.secrets.push(...secrets);
	const waiting = await preview();
	expect(waiting.resources.filter((r) => r.action !== "unchanged")).toEqual([
		expect.objectContaining({
			kind: "ruleset",
			action: "manual",
			step: expect.stringContaining("Turn on"),
		}),
	]);
	Object.assign(github.rulesets[0] ?? {}, { enforcement: "active" });
	expect(new Set(Object.values(actions(await preview())))).toEqual(
		new Set(["unchanged"]),
	);
});

it("asks for a workflow or Actions that are turned off", async () => {
	const { github, preview } = setup();
	const step = async () =>
		(await preview()).resources.find((r) => r.kind === "workflow")?.step;
	expect(await step()).toContain("Commit and push");
	github.workflows.push({ path: workflow, state: "disabled_manually" });
	expect(await step()).toContain("Turn on this workflow");
	github.actionsEnabled = false;
	expect(await step()).toContain("Turn on GitHub Actions");
});

it("shows the plan and every manual step to a person", async () => {
	const { preview } = setup();
	const plan = await preview();
	const text = renderProvisioning(plan);
	expect(text).toContain("acme/shop");
	expect(text).toMatch(/create +environment factory-trusted/);
	expect(text).toContain("Steps for you");
	expect(text).toContain("secret FACTORY_REVIEW_KEY");
	expect(text).toContain(`Plan ${plan.digest}`);
});
