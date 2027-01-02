import {
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
	loadProjectConfig,
	parseProjectConfig,
	projectConfigJsonSchema,
} from "./index.js";

const defaultComplexity = {
	trivial: { files: 1, lines: 20 },
	small: { files: 5, lines: 200 },
	medium: { files: 20, lines: 800 },
};

const defaultBreakers = {
	failedImplementations: 5,
	failedChecks: 5,
	outages: 5,
	unresolvedDisputes: 3,
	failedVerifications: 1,
	createdTickets: 5,
};

it("loads minimal YAML with conservative documented defaults", () => {
	expect(parseProjectConfig("{}")).toEqual({
		version: 1,
		team: "fullstack-typescript",
		securityProfile: "team",
		autonomyLevel: 1,
		execution: { provider: "claude-code" },
		budgets: { maxAttempts: 3 },
		showCosts: true,
		breakers: defaultBreakers,
		complexity: defaultComplexity,
		identities: {},
		credentials: {},
	});
});

it("loads an explicitly configured project without inventing spending caps", () => {
	expect(
		parseProjectConfig(`
version: 1
team: custom-team
securityProfile: enterprise
autonomyLevel: 3
execution:
  provider: claude-code
  model: claude-sonnet
budgets:
  maxConcurrentImplementers: 2
  maxConcurrentReviewers: 3
  maxAttempts: 5
  maxRuntimeSeconds: 300
  maxTokensPerTicket: 10000
  maxCostPerTicket: 5.5
credentials:
  providerSecret: CLAUDE_API_KEY
identities:
  engineering: {appId: 11}
  review: {appId: 22, privateKeySecret: REVIEW_KEY}
`),
	).toEqual({
		version: 1,
		team: "custom-team",
		securityProfile: "enterprise",
		autonomyLevel: 3,
		execution: { provider: "claude-code", model: "claude-sonnet" },
		budgets: {
			maxConcurrentImplementers: 2,
			maxConcurrentReviewers: 3,
			maxAttempts: 5,
			maxRuntimeSeconds: 300,
			maxTokensPerTicket: 10000,
			maxCostPerTicket: 5.5,
		},
		showCosts: true,
		breakers: defaultBreakers,
		complexity: defaultComplexity,
		credentials: {
			providerSecret: "CLAUDE_API_KEY",
		},
		identities: {
			engineering: { appId: 11, privateKeySecret: "FACTORY_ENGINEERING_KEY" },
			review: { appId: 22, privateKeySecret: "REVIEW_KEY" },
		},
	});
});

it.each([
	"autonomyLevel: 5",
	"autonomyLevel: '2'",
	"securityProfile: unknown",
	"budgets: {maxAttempts: 0}",
	"budgets: {maxConcurrentImplementers: 1.5}",
	"execution: {provider: other}",
	"execution: {model: sk-ant-example}",
	"credentials: {providerSecret: sk-ant-example}",
	"credentials: {providerSecret: AKIAABCDEFGHIJKLMNOP}",
	"credentials: {providerSecret: ASIAABCDEFGHIJKLMNOP}",
	"credentials: {providerSecret: GITHUB_FAKE_KEY}",
	"credentials: {apiKey: example}",
	"unknown: true",
	"version: 1\nversion: 2",
	"team: !custom example",
	"team: &ref example\nexecution: {model: *ref}",
	"[]",
])("rejects invalid configuration: %s", (source) => {
	expect(() => parseProjectConfig(source)).toThrow(
		/Invalid project configuration/,
	);
});

it("keeps App keys apart from the credential agents run with", () => {
	for (const app of ["engineering: {appId: 1", "review: {appId: 1"])
		expect(() =>
			parseProjectConfig(
				`{credentials: {providerSecret: KEY}, identities: {${app}, privateKeySecret: KEY}}}`,
			),
		).toThrow("Invalid project configuration at credentials.providerSecret");
	expect(() =>
		parseProjectConfig(
			"{credentials: {providerSecret: FACTORY_REVIEW_KEY}, identities: {review: {appId: 1}}}",
		),
	).toThrow("credentials.providerSecret");
});

it("lets a project name the Apps that may pass on an authorization", () => {
	const { authorization } = parseProjectConfig(
		"authorization: {viaApps: [33]}",
	);
	expect(authorization).toEqual({ viaApps: [33] });
	expect(parseProjectConfig("{}")).not.toHaveProperty("authorization");
	for (const source of [
		"authorization: {viaApps: []}",
		"authorization: {viaApps: [claude]}",
		"authorization: {viaApps: 33}",
		"authorization: {}",
		"authorization: {anyApp: true}",
	])
		expect(() => parseProjectConfig(source)).toThrow(
			"Invalid project configuration at authorization",
		);
});

it.each([
	"engineering",
	"review",
])("never lets the factory's %s App authorize work", (role) => {
	expect(() =>
		parseProjectConfig(
			`{identities: {${role}: {appId: 11}}, authorization: {viaApps: [33, 11]}}`,
		),
	).toThrow(
		"Invalid project configuration at authorization.viaApps (The factory's own Apps cannot authorize work)",
	);
});

it("does not echo submitted secret values or unknown keys in errors", () => {
	expect(() =>
		parseProjectConfig("credentials: {sk-ant-fake: sk-ant-example}"),
	).toThrow(/^Invalid project configuration/);
	try {
		parseProjectConfig("credentials: {sk-ant-fake: sk-ant-example}");
	} catch (error) {
		expect(String(error)).not.toContain("sk-ant");
	}
});

it("keeps the distributed editor schema in sync with canonical validation", () => {
	expect(
		JSON.parse(readFileSync("schemas/project-config.schema.json", "utf8")),
	).toEqual(projectConfigJsonSchema());
});

it("refuses a configuration file that is a symbolic link", () => {
	const root = mkdtempSync(join(tmpdir(), "factory-config-"));
	try {
		writeFileSync(join(root, "elsewhere.yml"), "autonomyLevel: 3");
		symlinkSync(join(root, "elsewhere.yml"), join(root, "config.yml"));
		expect(() => loadProjectConfig(join(root, "config.yml"))).toThrow(
			"Project configuration is not a regular file",
		);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
