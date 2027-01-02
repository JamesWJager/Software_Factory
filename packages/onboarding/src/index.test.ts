import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, expect, it } from "vitest";
import {
	type ProjectConfig,
	parseProjectConfig,
} from "../../config/src/index.js";
import { resolveProjectTeam } from "../../registry/src/index.js";
import { askChoices, configure, proposeChoices } from "./index.js";

const roots: string[] = [];
function project(files: Record<string, string> = {}) {
	const root = mkdtempSync(join(tmpdir(), "factory-onboarding-"));
	roots.push(root);
	for (const [path, text] of Object.entries(files)) {
		mkdirSync(dirname(join(root, path)), { recursive: true });
		writeFileSync(join(root, path), text);
	}
	return root;
}
afterEach(() => {
	for (const root of roots.splice(0))
		rmSync(root, { recursive: true, force: true });
});
const propose = (files: Record<string, string>) =>
	proposeChoices(process.cwd(), project(files));
const manifest = (...dependencies: string[]) =>
	JSON.stringify({
		dependencies: Object.fromEntries(dependencies.map((d) => [d, "1"])),
	});
/** Answers each question from a script and records what was shown. */
function person(...answers: string[]) {
	const shown: string[] = [];
	return {
		shown,
		ask: async (question: string) => {
			shown.push(question);
			const answer = answers.shift();
			if (answer === undefined) throw Error("Ran out of answers");
			return answer;
		},
		tell: (message: string) => {
			shown.push(message);
		},
	};
}

it("suggests leaving out specialists for technology the project lacks", () => {
	expect(
		propose({ "package.json": manifest("react", "typescript") }).disabledAgents,
	).toEqual(["nextjs", "nestjs"]);
	expect(
		propose({ "package.json": manifest("next", "react", "left-pad") })
			.disabledAgents,
	).toEqual(["typescript", "nestjs"]);
	expect(
		propose({ "package.json": manifest("left-pad") }).disabledAgents,
	).toHaveLength(4);
	expect(propose({ "go.mod": "module x" }).disabledAgents).toEqual([
		"typescript",
		"react",
		"nextjs",
		"nestjs",
	]);
});

it("suggests waiting for the workflows that check the project", () => {
	const workflow = (name: string) => `.github/workflows/${name}.yml`;
	expect(
		propose({
			[workflow("ci")]: "name: CI\non: [push, pull_request]",
			[workflow("lint")]: "name: Lint\non: {pull_request: {}}",
			[workflow("again")]: "name: CI\non: push",
			[workflow("nightly")]: "name: Nightly\non: {schedule: []}",
			[workflow("unnamed")]: "on: push",
			[workflow("two")]: 'name: "Build, test"\non: push',
			[workflow("broken")]: "name: [",
			[workflow("software-factory")]: "name: Own\non: push",
		}),
	).toEqual(parseProjectConfig("checks: {workflows: [CI, Lint]}"));
});

it("suggests nothing when there is no evidence to go on", () => {
	expect(propose({})).toEqual(parseProjectConfig("{}"));
	expect(propose({ "package.json": "{" }).disabledAgents).toBeUndefined();
});

it("starts from the project's own configuration when it has one", () => {
	const yaml = "autonomyLevel: 3\ndisabledAgents: [css]";
	expect(
		propose({ ".factory/config.yml": yaml, "package.json": manifest("react") }),
	).toEqual(parseProjectConfig(yaml));
});

it("gives the same configuration for the same answers, asked or supplied", async () => {
	const base = parseProjectConfig("{}");
	const supplied = configure(base, {
		"security-profile": "enterprise",
		"autonomy-level": "3",
		"disabled-agents": "css, react",
		"max-attempts": "2",
		"max-cost-per-ticket": "4.5",
		"pause-at-daily-ai-cost": "10",
		"max-weekly-ai-cost": "15",
		"week-starts-on": "Wednesday",
		"show-costs": "No",
		"provider-secret": "CLAUDE_KEY",
		"engineering-app-id": "11",
		"review-app-id": "22",
		"require-up-to-date": "Yes",
		"ci-workflows": "CI, Lint",
	});
	const { ask, tell } = person(
		"",
		"enterprise",
		"3",
		"css, react",
		"2",
		"4.5",
		"10",
		"15",
		"wednesday",
		"",
		"no",
		"CLAUDE_KEY",
		"11",
		"22",
		"yes",
		"CI, Lint",
	);
	expect(await askChoices(base, ask, tell)).toEqual(supplied);
	expect(supplied).toEqual(
		parseProjectConfig(
			"{showCosts: false, securityProfile: enterprise, autonomyLevel: 3, disabledAgents: [css, react], budgets: {maxAttempts: 2, maxCostPerTicket: 4.5, maxWeeklyAiCost: 15, weekStartsOn: wednesday}, breakers: {dailyAiCost: 10}, credentials: {providerSecret: CLAUDE_KEY}, identities: {engineering: {appId: 11}, review: {appId: 22}}, pullRequests: {requireUpToDate: true}, checks: {workflows: [CI, Lint]}}",
		),
	);
});

it("keeps every current choice when each question is left blank", async () => {
	const base = parseProjectConfig(
		"{autonomyLevel: 2, disabledAgents: [css], execution: {model: some-model}, budgets: {maxTokensPerTicket: 9, maxMonthlyAiCost: 20}, identities: {review: {appId: 22, privateKeySecret: KEY}}}",
	);
	const { ask, tell, shown } = person(...Array(16).fill(""));
	expect(await askChoices(base, ask, tell)).toEqual(base);
	expect(shown.join("\n")).toContain("[css]");
	expect(shown.join("\n")).toContain("[none]");
	expect(shown.join("\n")).toContain("(yes or no) [no]");
	expect(shown.join("\n")).toContain("00:00 UTC [monday]");
});

it("asks about automatic merges only at the level that covers them", async () => {
	const answers = Array(17).fill("");
	const low = person(...answers);
	await askChoices(parseProjectConfig("{}"), low.ask, low.tell);
	expect(low.shown.join("\n")).not.toContain("without asking you each time");
	const high = person(...answers);
	const base = parseProjectConfig("autonomyLevel: 4");
	expect(await askChoices(base, high.ask, high.tell)).toEqual(base);
	expect(high.shown.join("\n")).toContain("without asking you each time");
	// Saying no leaves nothing behind.
	expect(configure(base, { "merge-into": "none" })).toEqual(base);
});

it("clears an optional choice when told none", () => {
	const base = parseProjectConfig(
		"{disabledAgents: [css], budgets: {maxCostPerTicket: 1}, identities: {review: {appId: 2}}}",
	);
	expect(
		configure(base, {
			"disabled-agents": "none",
			"max-cost-per-ticket": "none",
			"review-app-id": "none",
		}),
	).toEqual(parseProjectConfig("{}"));
});

it("asks again after an answer it cannot accept, without repeating it", async () => {
	const { ask, tell, shown } = person(
		...["", "", "9", "2", "", "", "", "", "", "", "", ""],
		...["sk-ant-synthetic", "CLAUDE_KEY", "", "", "perhaps", "no", ""],
	);
	expect(await askChoices(parseProjectConfig("{}"), ask, tell)).toMatchObject({
		autonomyLevel: 2,
		credentials: { providerSecret: "CLAUDE_KEY" },
		pullRequests: { requireUpToDate: false },
	});
	expect(shown.join("\n")).toContain(
		"Invalid project configuration at autonomyLevel",
	);
	expect(shown.join("\n")).not.toContain("sk-ant");
});

it("asks again when a choice does not fit the team", async () => {
	const base = parseProjectConfig("{}");
	const { ask, tell, shown } = person(
		...["", "", "", "raect", "react", ...Array(12).fill("")],
	);
	const check = (config: ProjectConfig) =>
		void resolveProjectTeam(process.cwd(), project(), config);
	expect(await askChoices(base, ask, tell, check)).toMatchObject({
		disabledAgents: ["react"],
	});
	expect(shown.join("\n")).toContain("Unknown agent in disabledAgents: raect");
});

it.each([
	["autonomy-level", "none"],
	["autonomy-level", "two"],
	["max-attempts", "0"],
	["max-cost-per-ticket", "-1"],
	["max-cost-per-ticket", "1e999"],
	["week-starts-on", "someday"],
	["provider-secret", "a key"],
])("rejects %s set to %s", (name, value) => {
	expect(() => configure(parseProjectConfig("{}"), { [name]: value })).toThrow(
		"Invalid project configuration",
	);
});
