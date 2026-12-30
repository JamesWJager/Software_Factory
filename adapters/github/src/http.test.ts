import { afterEach, expect, it, vi } from "vitest";
import { Secret } from "../../../packages/secrets/src/index.js";
import { fetchTransport } from "./http.js";

afterEach(() => vi.unstubAllGlobals());
function answer(body: string, status = 200) {
	const fetch = vi.fn<(url: string, init: RequestInit) => Promise<Response>>(
		async () => new Response(body, { status, headers: { "X-Test": "yes" } }),
	);
	vi.stubGlobal("fetch", fetch);
	return fetch;
}

it("sends the token to GitHub's API only and follows no redirect", async () => {
	const fetch = answer('{"ok":true}');
	const response = await fetchTransport({
		method: "POST",
		path: "/repos/acme/shop/issues",
		token: new Secret("the-token"),
		body: { title: "x" },
	});
	expect(response).toMatchObject({
		status: 200,
		headers: { "x-test": "yes" },
		body: { ok: true },
	});
	const [url, init] = fetch.mock.calls[0] ?? [];
	expect(url).toBe("https://api.github.com/repos/acme/shop/issues");
	expect(init).toMatchObject({
		method: "POST",
		redirect: "error",
		body: '{"title":"x"}',
		headers: { authorization: "Bearer the-token" },
	});
});

it.each([
	"@evil.example/x",
	"evil",
	"//evil.example",
	".evil.example",
])("refuses the path %s, which could reach another host", async (path) => {
	const fetch = answer("{}");
	await expect(
		fetchTransport({ method: "GET", path, token: new Secret("the-token") }),
	).rejects.toThrow("Invalid GitHub path");
	expect(fetch).not.toHaveBeenCalled();
});

it("reports a page or an empty answer by its status", async () => {
	for (const body of ["<html>Bad gateway</html>", ""]) {
		answer(body, 502);
		expect(
			await fetchTransport({ method: "GET", path: "/rate_limit" }),
		).toMatchObject({ status: 502, body: undefined });
	}
});
