import { expect, it } from "vitest";
import { parseProjectConfig } from "../../../packages/config/src/index.js";
import {
	changesOf,
	labelColors,
	planProvisioning,
	renderProvisioning,
} from "../../../packages/installation/src/index.js";
import {
	type TicketState,
	ticketStates,
} from "../../../packages/lifecycle/src/index.js";
import { FakeGitHub } from "../../../tests/support/fake-github.js";
import { createClient } from "./client.js";
import { activateRuleset, provision, readResources } from "./provisioning.js";

const labelNames = [...Object.keys(ticketStates), "skip-factory-review"];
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
		"app engineering": "unverified",
		"app review": "unverified",
		"environment factory-trusted": "create",
		"environment factory-agents": "create",
		"ruleset Software Factory": "create",
		"variable FACTORY_ENABLED": "create",
		"variable IMPLEMENTATION_ENABLED": "create",
		"variable REVIEW_ENABLED": "create",
		"variable MERGE_ENABLED": "create",
		"variable TICKET_CREATION_ENABLED": "create",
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
	expect(github.labels.map((label) => label.name)).toEqual(labelNames);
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
	expect(changesOf(plan)).toEqual([]);
	const before = github.writes.length;
	expect((await preview()).digest).toBe(plan.digest);
	await run();
	expect(github.writes).toHaveLength(before);
});

const valuesOf = ({ variables }: FakeGitHub) =>
	Object.fromEntries([...variables.values()].map((v) => [v.name, v.value]));

it("creates the switches that are missing, and never changes one", async () => {
	const { github, preview, run } = setup();
	github.variables.put("REVIEW_ENABLED", "false");
	github.variables.put("TICKET_CREATION_ENABLED", "flase");
	github.variables.put("OTHER", "1");
	const existing = structuredClone([...github.variables.values()]);
	expect(renderProvisioning(await preview())).toContain(
		"create     variable IMPLEMENTATION_ENABLED (factory): Set it to false to stop agents from writing code, corrections included. It starts as true",
	);
	expect((await run()).refused).toEqual([]);
	expect(valuesOf(github)).toEqual({
		FACTORY_ENABLED: "true",
		IMPLEMENTATION_ENABLED: "true",
		REVIEW_ENABLED: "false",
		MERGE_ENABLED: "true",
		TICKET_CREATION_ENABLED: "flase",
		OTHER: "1",
	});
	expect([...github.variables.values()].slice(0, 3)).toEqual(existing);
	expect(changesOf(await preview())).toEqual([]);
});

it("takes a switch that a person adds meanwhile for what it is", async () => {
	const { github, client, config, preview } = setup();
	const { digest } = await preview();
	github.beforeNext("POST", "/actions/variables", async () => {
		github.variables.put("FACTORY_ENABLED", "false");
	});
	const { refused, plan } = await provision({
		client,
		config,
		approval: digest,
	});
	expect(refused).toEqual([]);
	expect(valuesOf(github).FACTORY_ENABLED).toBe("false");
	expect(changesOf(plan)).toEqual([]);
});

it("finds a switch whatever its case is", async () => {
	const { github, preview } = setup();
	github.variables.put("factory_enabled", "false");
	expect(
		(await preview()).resources.find(({ name }) => name === "FACTORY_ENABLED"),
	).toMatchObject({ action: "unchanged" });
});

it.each([
	["read", "GET", 403, "Resource not accessible by personal access token"],
	["read", "GET", 404, "Not Found"],
	["create", "POST", 403, "Resource not accessible by personal access token"],
])("names the access it lacks to %s the switches, and does the rest", async (_, method, status, message) => {
	const { github, preview, run } = setup();
	github.refuse(method, "/actions/variables", () => ({
		status,
		headers: {},
		body: { message },
	}));
	const plan = await preview();
	const { refused } = await run();
	const said =
		method === "GET"
			? plan.resources.flatMap(({ kind, step }) =>
					kind === "variable" ? [step] : [],
				)
			: refused.map(({ reason }) => reason);
	expect(said).toHaveLength(5);
	for (const text of said) expect(text).toContain("write access to Variables");
	expect(github.environments.size).toBe(2);
	expect(github.rulesets).toHaveLength(1);
	expect(valuesOf(github)).toEqual({});
});

it("changes nothing without approval of exactly this plan", async () => {
	const { github, client, config, preview } = setup();
	const { digest } = await preview();
	github.labels.push({ name: "blocked", color: "d73a4a", description: "Ours" });
	await expect(provision({ client, config, approval: digest })).rejects.toThrow(
		"The plan changed since it was approved",
	);
	expect(github.writes).toEqual([]);
});

it("leaves settings that are already there alone", async () => {
	const { github, preview, run, actions } = setup();
	github.labels.push({ name: "Blocked", color: "c5def5", description: "Ours" });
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
	expect(github.labels.find((l) => l.name === "Blocked")).toEqual({
		name: "Blocked",
		color: "c5def5",
		description: "Ours",
	});
	expect(github.environments.get("factory-trusted")?.branches).toBeNull();
	expect(github.rulesets[0]).toEqual(theirs);
	expect(actions(await preview())).toMatchObject({
		"secret CLAUDE_KEY": "unchanged",
		"secret FACTORY_REVIEW_KEY": "manual",
	});
});

it("colors only the labels for which nobody chose a color", async () => {
	const { github, preview, run } = setup();
	await run();
	const fresh = structuredClone(github.labels);
	const label = (state: TicketState) => {
		const found = github.labels.find(({ name }) => name === state);
		if (!found) throw Error(`There is no label ${state}`);
		return found;
	};
	// As an earlier version of the factory created it.
	label("needs-info").color = "c5def5";
	// As GitHub creates one that somebody adds to a ticket through the API.
	Object.assign(label("in-review"), { color: "ededed", description: null });
	// These belong to somebody who made them or chose their color.
	label("blocked").color = "000000";
	Object.assign(label("verifying"), { color: "c5def5", description: "Ours" });
	const before = structuredClone(github.labels);
	const writes = github.writes.length;

	const plan = await preview();
	expect(renderProvisioning(plan)).toContain(
		"update     label needs-info (project): Its color changes from #c5def5, which nobody chose, to #fbca04",
	);
	const changed = changesOf(plan).map(({ name }) => name);
	expect(changed).toEqual(["needs-info", "in-review"]);
	await run();
	expect(github.writes).toHaveLength(writes + 2);
	for (const [index, found] of github.labels.entries())
		expect(found).toEqual(
			changed.includes(found.name)
				? { ...before[index], color: fresh[index]?.color }
				: before[index],
		);
	expect(changesOf(await preview())).toEqual([]);
});

it("colors a label under the name it has in the project", async () => {
	const { github, run } = setup();
	github.labels.push({ name: "Blocked", color: "EDEDED", description: null });
	await run();
	expect(github.labels[0]).toEqual({
		name: "Blocked",
		color: labelColors.blocked,
		description: null,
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
	expect(github.labels).toHaveLength(labelNames.length);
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
	expect(github.labels).toHaveLength(labelNames.length);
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
	const left = waiting.resources.filter((r) => r.action !== "unchanged");
	expect(left).toEqual([
		expect.objectContaining({
			kind: "app",
			step: expect.stringContaining("11"),
		}),
		expect.objectContaining({
			kind: "app",
			step: expect.stringContaining("22"),
		}),
		expect.objectContaining({
			kind: "ruleset",
			action: "manual",
			step: expect.stringContaining("Turn on"),
		}),
	]);
	Object.assign(github.rulesets[0] ?? {}, { enforcement: "active" });
	expect(new Set(Object.values(actions(await preview())))).toEqual(
		new Set(["unverified", "unchanged"]),
	);
});

it("asks for a workflow or Actions that are turned off", async () => {
	const { github, preview } = setup();
	const step = async () =>
		(await preview()).resources.find((r) => r.kind === "workflow")?.step;
	expect(await step()).toContain("Commit and push");
	github.workflows.push({ path: workflow, state: "disabled_manually" });
	expect(await step()).toContain("disabled_manually");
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
	// What somebody approves has to be in front of them.
	expect(text).toContain("only jobs on main can use it");
	expect(text).toContain("starts turned off");
	expect(text).toContain(`Plan ${plan.digest}`);
});

it("never replaces an environment that exists, whatever its state or case", async () => {
	const { github, preview, run, actions } = setup();
	const protection = { secrets: [], reviewers: ["owner"] };
	github.environments.set("Factory-Trusted", { ...protection, branches: null });
	github.environments.set("factory-agents", { ...protection, branches: [] });
	expect(renderProvisioning(await preview())).toContain(
		"adds the branch main to the environment that exists",
	);
	await run();
	expect([...github.environments]).toEqual([
		["Factory-Trusted", { ...protection, branches: null }],
		["factory-agents", { ...protection, branches: ["main"] }],
	]);
	expect(actions(await preview())["environment factory-trusted"]).toBe(
		"manual",
	);
});

it("does not take settings it cannot read for missing ones", async () => {
	const { github, preview, run } = setup();
	const forbidden = () => ({
		status: 403,
		headers: {},
		body: { message: "No" },
	});
	github.environments.set("factory-trusted", { branches: null, secrets: [] });
	github.refuse("GET", "/environments", forbidden);
	const { resources } = await preview();
	expect(resources.filter((r) => r.kind === "environment")).toEqual([
		expect.objectContaining({ action: "manual" }),
		expect.objectContaining({ action: "manual" }),
	]);
	await run();
	expect(github.environments.get("factory-trusted")?.branches).toBeNull();
});

it("still reports what it did when secrets cannot be read afterwards", async () => {
	const { github, run } = setup();
	github.refuse("GET", "/environments/factory-trusted/secrets", () => ({
		status: 403,
		headers: {},
		body: { message: "No" },
	}));
	const { plan } = await run();
	expect(
		plan.resources.find((r) => r.name === "FACTORY_REVIEW_KEY"),
	).toMatchObject({
		action: "unverified",
		step: expect.stringContaining("factory-trusted"),
	});
});

it("reads only the environments it needs", async () => {
	const { github, preview } = setup();
	for (let n = 0; n < 50; n++)
		github.environments.set(`preview-${n}`, { branches: [], secrets: [] });
	await preview();
	expect(github.requests.length).toBeLessThan(10);
});

it("accepts a ruleset that leaves out another branch", async () => {
	const { github, run, preview, actions } = setup();
	await run();
	Object.assign(github.rulesets[0] ?? {}, {
		enforcement: "active",
		conditions: {
			ref_name: { include: ["~ALL"], exclude: ["refs/heads/legacy"] },
		},
	});
	expect(actions(await preview())["ruleset Software Factory"]).toBe(
		"unchanged",
	);
	Object.assign(github.rulesets[0] ?? {}, {
		conditions: { ref_name: { include: ["~ALL"], exclude: ["refs/heads/m*"] } },
	});
	expect(actions(await preview())["ruleset Software Factory"]).toBe("manual");
});

it("asks for an App that is not configured", async () => {
	const { client } = setup();
	const plan = planProvisioning(
		parseProjectConfig("{}"),
		await readResources(client),
	);
	expect(
		plan.resources.filter((r) => r.kind === "app").map((r) => r.action),
	).toEqual(["manual", "manual"]);
	expect(plan.resources.find((r) => r.kind === "ruleset")?.action).toBe(
		"manual",
	);
});

it("compares the rule on up-to-date branches with what the project chose", async () => {
	const { github, client, config, preview, run } = setup();
	const strict = {
		...config,
		pullRequests: { requireUpToDate: true, maxUpdates: 3 },
	};
	const found = async (wanted = config) => {
		const { resources } = planProvisioning(wanted, await readResources(client));
		return resources.find(({ kind }) => kind === "ruleset");
	};
	const policy = () => {
		const [, checks] = github.rulesets[0]?.rules as {
			parameters: { strict_required_status_checks_policy: boolean };
		}[];
		return checks?.parameters;
	};
	expect(await found()).toMatchObject({
		action: "create",
		description: expect.stringContaining("while they are behind"),
	});
	expect(await found(strict)).toMatchObject({
		action: "create",
		description: expect.stringContaining("paid reviews and approval again"),
	});

	await run();
	Object.assign(github.rulesets[0] ?? {}, { enforcement: "active" });
	expect(policy()?.strict_required_status_checks_policy).toBe(false);
	expect(await found()).toMatchObject({ action: "unchanged" });
	expect(await found(strict)).toMatchObject({
		action: "manual",
		step: expect.stringContaining("Turn on"),
	});

	Object.assign(policy() ?? {}, { strict_required_status_checks_policy: true });
	expect(await found(strict)).toMatchObject({ action: "unchanged" });
	expect(await found()).toMatchObject({
		action: "manual",
		step: expect.stringContaining("Turn off"),
	});
	const before = github.writes.length;
	expect((await preview()).resources).toContainEqual(await found());
	await run();
	expect(github.writes).toHaveLength(before);
});

it("turns on its ruleset after an approval of its own, and changes nothing else", async () => {
	const { github, client, config, preview, run, actions } = setup();
	await run();
	const [made] = github.rulesets;
	Object.assign(made ?? {}, { bypass_actors: [{ actor_id: 5 }] });
	const before = structuredClone(made);
	// An approval of the other settings never does it.
	await run();
	expect(made?.enforcement).toBe("disabled");

	const { digest } = await preview();
	await activateRuleset({ client, config, approval: digest });
	expect(made).toEqual({
		...before,
		enforcement: "active",
		updated_at: github.now,
	});
	expect(actions(await preview())["ruleset Software Factory"]).toBe(
		"unchanged",
	);
});

it("does not turn on a ruleset that changed, does not fit or is not there", async () => {
	const { github, client, config, preview, run } = setup();
	const activate = async (approval?: string) =>
		activateRuleset({
			client,
			config,
			approval: approval ?? (await preview()).digest,
		});
	await expect(activate()).rejects.toThrow("cannot be turned on");
	await run();
	const { digest } = await preview();
	const [made] = github.rulesets;
	const rules = made?.rules;
	Object.assign(made ?? {}, { rules: [] });
	await expect(activate(digest)).rejects.toThrow("changed since");
	await expect(activate()).rejects.toThrow("cannot be turned on");
	expect(made?.enforcement).toBe("disabled");

	// GitHub's documentation does not say that it keeps what a request leaves out.
	Object.assign(made ?? {}, { rules });
	github.keepsRules = false;
	await expect(activate()).rejects.toThrow("changed more than that");
});
