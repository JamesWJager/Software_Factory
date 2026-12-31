import { inspect } from "node:util";
import { expect, it } from "vitest";
import { redact, Secret } from "./index.js";

it("never shows a secret unless it is revealed on purpose", () => {
	const secret = new Secret("hunter2-value");
	for (const shown of [
		String(secret),
		`${secret}`,
		JSON.stringify({ secret }),
		inspect(secret),
		inspect({ nested: { secret } }, { depth: 9, showHidden: true }),
		Object.values(secret).join(),
	])
		expect(shown).not.toContain("hunter2");
	expect(secret.reveal()).toBe("hunter2-value");
	expect(() => new Secret("  ")).toThrow("Empty secret");
});

const token = (prefix: string) => `${prefix}${"a1B2".repeat(9)}`;
it.each([
	["an installation token", token("ghs_")],
	[
		"a long installation token",
		`ghs_123456_${token("eyJ")}.${token("eyJ")}.a1B2-_x`,
	],
	["a personal token", token("ghp_")],
	["a fine-grained token", `github_pat_${"a1B2_".repeat(12)}`],
	["a provider key", `sk-ant-api03-${"a1B2-".repeat(8)}`],
	["an AWS key", "AKIAABCDEFGHIJKLMNOP"],
	["a signed token", `eyJhbGciOi.eyJpc3MiOi.${"c2ln".repeat(5)}`],
	["a bearer header", "Bearer abcdef0123456789"],
	["a basic header", "basic YWJjOmRlZg=="],
	["a package token", token("npm_")],
	["a GitLab token", token("glpat-")],
	["a Google key", token("AIza")],
	["a Slack address", "https://hooks.slack.com/services/T0/B0/a1B2a1B2"],
	["a variable", "AWS_SECRET_ACCESS_KEY=a1B2/a1B2+a1B2"],
	["a setting", '"db_password": "a1B2-hunter2"'],
	["a URL password", "https://user:hunter2pass@example.com"],
	[
		"a private key",
		"-----BEGIN RSA PRIVATE KEY-----\nMIIabc\ndef==\n-----END RSA PRIVATE KEY-----",
	],
	["a cut-off private key", "-----BEGIN PRIVATE KEY-----\nMIIabc\ndef"],
])("removes %s from text it was not told about", (_case, value) => {
	const text = redact(`before ${value} after`);
	expect(text).toContain("before ");
	expect(text).toContain("[redacted]");
	for (const part of [
		"a1B2",
		"MIIabc",
		"hunter2",
		"ABCDEFGH",
		"c2ln",
		"YWJj",
		"abcdef01",
	])
		expect(text).not.toContain(part);
});

it("keeps ordinary words about secrets", () => {
	for (const text of [
		"The token expired, and maxTokensPerTicket: 10000 is too low",
		"src/password.ts:12 has no test",
	])
		expect(redact(text)).toBe(text);
});

it("removes known secrets, also when they are encoded", () => {
	const secret = new Secret("p@ss/word+1");
	const text = [
		"plain p@ss/word+1",
		`url ${encodeURIComponent("p@ss/word+1")}`,
		`base64 ${Buffer.from("p@ss/word+1").toString("base64")}`,
		`json ${JSON.stringify("p@ss/word+1")}`,
	].join("\n");
	expect(redact(text, [secret])).toBe(
		'plain [redacted]\nurl [redacted]\nbase64 [redacted]\njson "[redacted]"',
	);
});

it("removes each line of a known secret that spans lines", () => {
	const key = new Secret("first-line-of-key\nsecond-line-of-key");
	expect(redact("saw second-line-of-key", [key])).toBe("saw [redacted]");
});

it("still recognizes other keys when it knows one", () => {
	const pem = (body: string) =>
		`-----BEGIN PRIVATE KEY-----\n${body}\n-----END PRIVATE KEY-----`;
	const text = redact(`found ${pem("other-key-material")}`, [
		new Secret(pem("our-key-material")),
	]);
	expect(text).toBe("found [redacted]");
});

it("leaves ordinary text alone", () => {
	const text = `Commit ${"a".repeat(40)} fixes #12 in src/token.ts, basic test`;
	expect(redact(text)).toBe(text);
});
