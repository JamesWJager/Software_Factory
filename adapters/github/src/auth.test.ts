import { generateKeyPairSync, verify } from "node:crypto";
import { inspect } from "node:util";
import { expect, it } from "vitest";
import { parseProjectConfig } from "../../../packages/config/src/index.js";
import { Secret } from "../../../packages/secrets/src/index.js";
import {
	appPermissions,
	authenticate,
	checkApp,
	loadIdentity,
	missingPermissions,
	purposes,
	refusalIn,
} from "./auth.js";
import type { GitHubRequest, Transport } from "./http.js";

const { privateKey, publicKey } = generateKeyPairSync("rsa", {
	modulusLength: 2048,
	privateKeyEncoding: { type: "pkcs8", format: "pem" },
	publicKeyEncoding: { type: "spki", format: "pem" },
});
const now = new Date("2027-03-10T12:00:00Z");
const token = `ghs_11_eyJ${"a1B2".repeat(9)}.eyJ${"a1B2".repeat(9)}.a1B2`;
const config = parseProjectConfig(
	"identities: {engineering: {appId: 11}, review: {appId: 22}}",
);
const secrets = {
	FACTORY_ENGINEERING_KEY: privateKey,
	FACTORY_REVIEW_KEY: privateKey,
};

/** Answers as GitHub's REST API documents, and records what it was asked. */
function github(over: { installation?: object; grant?: object } = {}) {
	const requests: GitHubRequest[] = [];
	const transport: Transport = async (request) => {
		requests.push(request);
		if (request.path === "/repos/acme/shop/installation")
			return {
				status: 200,
				headers: {},
				body: {
					id: 99,
					app_id: 11,
					app_slug: "factory-engineering",
					suspended_at: null,
				},
				...over.installation,
			};
		if (request.path === "/app/installations/99/access_tokens")
			return {
				status: 201,
				headers: {},
				body: {
					token,
					expires_at: "2027-03-10T13:00:00Z",
					permissions: {
						metadata: "read",
						...(request.body as { permissions: object }).permissions,
					},
					repository_selection: "selected",
					repositories: [{ full_name: "acme/shop" }],
					...over.grant,
				},
			};
		return { status: 404, headers: {}, body: { message: "Not Found" } };
	};
	return { requests, transport };
}
const connect = (
	transport: Transport,
	over: Partial<Parameters<typeof authenticate>[0]> = {},
) =>
	authenticate({
		transport,
		config,
		secrets,
		repository: "acme/shop",
		projectRepository: "acme/shop",
		purpose: "publish-change",
		now: () => now,
		...over,
	});

it("signs in as the App and asks for one repository and purpose only", async () => {
	const { requests, transport } = github();
	const access = await connect(transport);
	expect(access.token.reveal()).toBe(token);
	expect(access.expiresAt).toEqual(new Date("2027-03-10T13:00:00Z"));
	expect(requests.at(-1)).toMatchObject({
		method: "POST",
		body: {
			repositories: ["shop"],
			permissions: { contents: "write", pull_requests: "write" },
		},
	});
	const jwt = requests[0]?.token?.reveal() ?? "";
	const [header = "", payload = "", signature = ""] = jwt.split(".");
	const decode = (part: string) =>
		JSON.parse(Buffer.from(part, "base64url").toString());
	expect(decode(header)).toEqual({ alg: "RS256", typ: "JWT" });
	const seconds = now.getTime() / 1000;
	expect(decode(payload)).toEqual({
		iss: "11",
		iat: seconds - 60,
		exp: seconds + 540,
	});
	expect(
		verify(
			"RSA-SHA256",
			Buffer.from(`${header}.${payload}`),
			publicKey,
			Buffer.from(signature, "base64url"),
		),
	).toBe(true);
});

it.each([
	["publish-change", "11", { contents: "write", pull_requests: "write" }],
	["manage-tickets", "11", { contents: "write", issues: "write" }],
	[
		"publish-review",
		"22",
		{
			checks: "write",
			contents: "read",
			pull_requests: "write",
			statuses: "read",
		},
	],
	["read-switches", "11", { actions_variables: "read" }],
	[
		"read-results",
		"11",
		{ checks: "read", contents: "read", statuses: "read" },
	],
] as const)("uses its own App and permissions to %s", async (purpose, app, permissions) => {
	const { requests, transport } = github({
		installation: {
			body: {
				id: 99,
				app_id: Number(app),
				app_slug: "factory",
				suspended_at: null,
			},
		},
	});
	await connect(transport, { purpose });
	const jwt = requests[0]?.token?.reveal() ?? "";
	const payload = Buffer.from(jwt.split(".")[1] ?? "", "base64url").toString();
	expect(JSON.parse(payload).iss).toBe(app);
	expect(requests.at(-1)?.body).toMatchObject({ permissions });
});

it("refuses one App for both implementation and review", () => {
	for (const identities of [
		"{engineering: {appId: 11}, review: {appId: 11}}",
		"{engineering: {appId: 11, privateKeySecret: KEY}, review: {appId: 22, privateKeySecret: KEY}}",
	])
		expect(() => parseProjectConfig(`identities: ${identities}`)).toThrow(
			"Invalid project configuration at identities",
		);
});

it.each([
	"acme/other",
	"evil/shop",
	"acme/shop/../other",
	"acme/shop?x=1",
	"ACME/shop#",
])("refuses repository %s without contacting GitHub", async (repository) => {
	const { requests, transport } = github();
	await expect(connect(transport, { repository })).rejects.toThrow(
		"is not the project this factory serves",
	);
	expect(requests).toEqual([]);
});

it.each([
	["the App is not installed there", { status: 404 }, "not installed"],
	[
		"the installation is suspended",
		{
			body: {
				id: 99,
				app_id: 11,
				app_slug: "factory-engineering",
				suspended_at: "2027-01-01T00:00:00Z",
			},
		},
		"suspended",
	],
	[
		"another App answered",
		{ body: { id: 99, app_id: 12, app_slug: "other", suspended_at: null } },
		"unexpected App",
	],
	["the answer is malformed", { body: { id: "x" } }, "Unexpected answer"],
])("fails when %s", async (_case, installation, message) => {
	const { transport } = github({ installation });
	await expect(connect(transport)).rejects.toThrow(message);
});

it.each([
	[
		"more repositories",
		{ repositories: [{ full_name: "acme/shop" }, { full_name: "acme/x" }] },
	],
	["another repository", { repositories: [{ full_name: "acme/x" }] }],
	[
		"every repository",
		{ repository_selection: "all", repositories: undefined },
	],
	[
		"more permission",
		{ permissions: { contents: "write", administration: "write" } },
	],
	["a higher level", { permissions: { metadata: "write", contents: "write" } }],
	["a long life", { expires_at: "2027-03-11T12:00:00Z" }],
	["an expired token", { expires_at: "2027-03-10T11:00:00Z" }],
])("refuses a token that covers %s", async (_case, grant) => {
	const { transport } = github({ grant });
	await expect(connect(transport)).rejects.toThrow(
		"GitHub granted different access than requested",
	);
});

it("reports what the App lacks when GitHub grants less than was asked", async () => {
	const { transport } = github({
		grant: { permissions: { metadata: "read", contents: "write" } },
	});
	await expect(connect(transport)).rejects.toThrow(
		"The engineering App needs these repository permissions: Contents: Read and write, Pull requests: Read and write.",
	);
});

it("explains which permissions the App needs when GitHub refuses them", async () => {
	const transport: Transport = async (request) =>
		request.method === "POST"
			? { status: 422, headers: {}, body: { message: "Unprocessable" } }
			: github().transport(request);
	await expect(connect(transport)).rejects.toThrow(
		"The engineering App needs these repository permissions: Contents: Read and write, Pull requests: Read and write.",
	);
});

it("names the permission that an App from before the switches lacks", async () => {
	const transport: Transport = async (request) =>
		request.method === "POST"
			? { status: 422, headers: {}, body: { message: "Unprocessable" } }
			: github().transport(request);
	const refusal = connect(transport, { purpose: "read-switches" });
	await expect(refusal).rejects.toThrow(
		"The engineering App needs these repository permissions: Variables: Read-only. Add what is missing on the page of the App, and accept it where the App is installed on acme/shop.",
	);
	// The guide reads it back out of a job's log.
	expect(refusalIn(`It failed. ${await refusal.catch(String)}`)).toEqual({
		identity: "engineering",
		state: "lacks permissions",
		permissions: { actions_variables: "read" },
	});
	expect(refusalIn("Something else went wrong.")).toBeUndefined();
	// Nobody is told to give an App more than the factory needs.
	expect(
		refusalIn(
			"The review App needs these repository permissions: Administration: Read and write.",
		),
	).toBeUndefined();
});

it.each([
	["not installed", { status: 404 }],
	[
		"suspended",
		{
			body: {
				id: 99,
				app_id: 11,
				app_slug: "factory-engineering",
				suspended_at: "2027-01-01T00:00:00Z",
			},
		},
	],
])("finds in the words of a job that an App is %s", async (state, installation) => {
	const { transport } = github({ installation });
	const said = await connect(transport).catch(String);
	expect(refusalIn(`${said}`)).toEqual({ identity: "engineering", state });
});

it("lets nothing change a variable, and nothing else of the factory read one", () => {
	expect(
		Object.entries(purposes).flatMap(([name, { permissions }]) =>
			"actions_variables" in permissions ? [[name, permissions]] : [],
		),
	).toEqual([["read-switches", { actions_variables: "read" }]]);
});

it("keeps keys and tokens out of errors, logs and JSON", async () => {
	const { requests, transport } = github();
	const access = await connect(transport);
	const shown = [
		inspect(access, { depth: 9 }),
		JSON.stringify(access),
		inspect(requests, { depth: 9 }),
	].join();
	expect(shown).not.toContain("a1B2");
	const leaky: Transport = async (request) => ({
		status: 500,
		headers: {},
		body: { message: `bad ${request.token?.reveal()} and ${token}` },
	});
	const error = await connect(leaky).catch((e: Error) => e);
	expect(inspect(error)).toContain("500");
	expect(inspect(error)).not.toContain("a1B2");
	expect(inspect(error)).not.toContain("eyJ");
});

it("loads a key only when it is one, and never repeats what it found", () => {
	expect(loadIdentity(config, "review", secrets).appId).toBe(22);
	expect(loadIdentity(config, "review", secrets).privateKey).toBeInstanceOf(
		Secret,
	);
	expect(() => loadIdentity(config, "review", {})).toThrow(
		"Secret FACTORY_REVIEW_KEY is not set",
	);
	const wrong = { FACTORY_REVIEW_KEY: "not-a-key-hunter2" };
	expect(() => loadIdentity(config, "review", wrong)).toThrow(
		/^Secret FACTORY_REVIEW_KEY is not a private key$/,
	);
	expect(() =>
		loadIdentity(parseProjectConfig("{}"), "review", secrets),
	).toThrow("No review App is configured");
});

it("reports an outage the same way as every other request", async () => {
	const down = async () => {
		throw Error("socket hang up");
	};
	await expect(connect(down)).rejects.toMatchObject({ kind: "unavailable" });
});

it("names every permission an App needs, for all its purposes", () => {
	// The documentation lists the same ones for the owner.
	expect(appPermissions("engineering")).toEqual({
		actions_variables: "read",
		checks: "read",
		contents: "write",
		issues: "write",
		pull_requests: "write",
		statuses: "read",
	});
	expect(appPermissions("review")).toEqual({
		checks: "write",
		contents: "read",
		pull_requests: "write",
		statuses: "read",
	});
	const { issues, ...rest } = appPermissions("engineering");
	expect(issues).toBe("write");
	expect(
		missingPermissions("engineering", { ...rest, issues: "read" }),
	).toEqual({ issues: "write" });
	// More than needed is no reason to send somebody back.
	expect(missingPermissions("review", { ...rest, checks: "write" })).toEqual(
		{},
	);
});

it.each([
	[401, 200, "wrong-key", ["/repos/acme/shop/installation"]],
	[404, 200, "not-installed", ["/repos/acme/shop/installation", "/app"]],
	[404, 404, "unknown-app", ["/repos/acme/shop/installation", "/app"]],
	[404, 401, "unknown-app", ["/repos/acme/shop/installation", "/app"]],
])("takes the answers %i and %i to an App's signature as %s", async (installation, app, answer, paths) => {
	const requests: GitHubRequest[] = [];
	const found = await checkApp({
		transport: async (request) => {
			requests.push(request);
			return request.path === "/app" && app === 200
				? { status: app, headers: {}, body: { id: 11 } }
				: {
						status: request.path === "/app" ? app : installation,
						headers: {},
						body: { message: "No" },
					};
		},
		appId: 11,
		privateKey: new Secret(privateKey),
		repository: "acme/shop",
		now: () => now,
	});
	expect(found).toEqual({ status: answer });
	// It only looks, and the key itself never leaves.
	expect(requests.map(({ method, path }) => [method, path])).toEqual(
		paths.map((path) => ["GET", path]),
	);
	for (const { token } of requests)
		expect(token?.reveal()).not.toContain("PRIVATE KEY");
});
