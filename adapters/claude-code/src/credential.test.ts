import { expect, it } from "vitest";
import { Secret } from "../../../packages/secrets/src/index.js";
import { checkCredential, credentialKind } from "./credential.js";

const apiKey = `sk-ant-api03-${"a1B2".repeat(20)}`;
const token = `sk-ant-oat01-${"a1B2".repeat(20)}`;

it("tells an API key from a subscription token, and neither from the rest", () => {
	expect(credentialKind(apiKey)).toBe("api-key");
	expect(credentialKind(token)).toBe("subscription");
	for (const other of [
		"",
		"sk-ant-api03-short",
		`sk-ant-oat01-${"a".repeat(20)}`,
		`sk-ant-admin01-${"a1B2".repeat(20)}`,
		`ghp_${"a1B2".repeat(20)}`,
		`${apiKey} and more`,
	])
		expect(credentialKind(other)).toBeUndefined();
});

it.each([
	[200, "works"],
	[401, "refused"],
	[403, "unknown"],
	[529, "unknown"],
] as const)("asks for the list of models, and takes %i as %s", async (status, answer) => {
	const requests: [unknown, RequestInit | undefined][] = [];
	const send: typeof fetch = async (address, options) => {
		requests.push([address, options]);
		return new Response("{}", { status });
	};
	expect(await checkCredential(new Secret(apiKey), send)).toBe(answer);
	expect(requests).toHaveLength(1);
	expect(requests[0]?.[0]).toBe("https://api.anthropic.com/v1/models?limit=1");
	expect(requests[0]?.[1]).toMatchObject({
		headers: { "x-api-key": apiKey },
		redirect: "error",
	});
	expect(requests[0]?.[1]?.method).toBeUndefined();
});

it("does not guess without an answer, or about a subscription", async () => {
	const broken: typeof fetch = async () => {
		throw Error("offline");
	};
	expect(await checkCredential(new Secret(apiKey), broken)).toBe("unknown");
	expect(await checkCredential(new Secret(token), broken)).toBe("unknown");
});
