import { expect, it } from "vitest";
import { z } from "zod";
import { FakeGitHub } from "../../../tests/support/fake-github.js";
import { createClient } from "./client.js";

const item = z.object({ id: z.number() });
function setup(over: Partial<Parameters<typeof createClient>[0]> = {}) {
	const github = new FakeGitHub();
	const waits: number[] = [];
	const client = createClient({
		transport: github.transport,
		repository: "acme/shop",
		wait: async (milliseconds) => {
			waits.push(milliseconds);
		},
		now: () => new Date("2027-03-10T12:00:00Z"),
		...over,
	});
	return { github, client, waits };
}
const fail =
	(status: number, headers = {}, message = "Nope") =>
	() => ({ status, headers, body: { message } });

it("reads every page of a list", async () => {
	const { github, client } = setup();
	github.pageSize = 2;
	github.comments.set(
		7,
		[1, 2, 3, 4, 5].map((id) => ({
			id,
			body: "",
			user: { login: "x", type: "User" as const },
		})),
	);
	const items = await client.list("/issues/7/comments", item);
	expect(items.map((i) => i.id)).toEqual([1, 2, 3, 4, 5]);
	expect(github.requests).toHaveLength(3);
});

it("fails rather than returning part of a very long list", async () => {
	const { client } = setup({
		transport: async () => ({
			status: 200,
			headers: {
				link: '<https://api.github.com/repos/acme/shop/issues?page=2>; rel="next"',
			},
			body: [{ id: 1 }],
		}),
	});
	await expect(client.list("/issues", item)).rejects.toThrow("too long");
});

it.each([
	"https://api.github.com/repositories/42/issues",
	"https://api.github.com/repos/acme/shop/issues",
	"https://api.github.com/repos/acme/other/pulls",
])("stays on the same list when the next page is given as %s", async (address) => {
	const paths: string[] = [];
	const { client } = setup({
		transport: async ({ path }) => {
			paths.push(path);
			const link = `<${address}?state=all&page=2>; rel="next"`;
			return {
				status: 200,
				headers: paths.length === 1 ? { link } : {},
				body: [],
			};
		},
	});
	await client.list("/issues?state=all", item);
	expect(paths).toEqual([
		"/repos/acme/shop/issues?state=all&per_page=100",
		"/repos/acme/shop/issues?state=all&page=2",
	]);
});

it("does not follow a next page on another host", async () => {
	const { client } = setup({
		transport: async () => ({
			status: 200,
			headers: { link: '<https://evil.example/issues?page=2>; rel="next"' },
			body: [],
		}),
	});
	await expect(client.list("/issues", item)).rejects.toThrow(
		"Unexpected next page",
	);
});

it("retries a read after an outage or a broken connection", async () => {
	const { github, client, waits } = setup();
	github.addIssue(7);
	github.failures.push(fail(502), () => Error("socket hang up"));
	expect(await client.get("/issues/7", item)).toEqual({ id: 5007 });
	expect(waits).toHaveLength(2);
	github.failures.push(fail(502), fail(502), fail(502), fail(502));
	await expect(client.get("/issues/7", item)).rejects.toMatchObject({
		kind: "unavailable",
	});
});

it("never repeats a write that may have gone through", async () => {
	const { github, client } = setup();
	github.addIssue(7);
	for (const failure of [fail(502), () => Error("socket hang up")]) {
		github.failures.push(failure);
		await expect(
			client.send("POST", "/issues/7/comments", { body: "x" }, item),
		).rejects.toMatchObject({ kind: "unavailable", mayHaveSucceeded: true });
	}
	expect(github.writes).toHaveLength(2);
});

it.each([
	[401, {}, "unauthorized"],
	[403, {}, "forbidden"],
	[404, {}, "not-found"],
	[409, {}, "conflict"],
	[410, {}, "not-found"],
	[422, {}, "invalid"],
	[418, {}, "unexpected"],
])("names what a %i means and does not retry it", async (status, headers, kind) => {
	const { github, client, waits } = setup();
	github.failures.push(fail(status, headers));
	await expect(client.get("/issues/7", item)).rejects.toMatchObject({
		kind,
		mayHaveSucceeded: false,
	});
	expect(waits).toEqual([]);
});

it.each([
	[429, { "retry-after": "30" }, "2027-03-10T12:00:30.000Z"],
	[
		403,
		{ "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1804683600" },
		"2027-03-10T13:00:00.000Z",
	],
	[403, { "retry-after": "60" }, "2027-03-10T12:01:00.000Z"],
])("reports when a rate limit (%i) ends instead of waiting", async (status, headers, until) => {
	const { github, client, waits } = setup();
	github.failures.push(fail(status, headers));
	const error = await client.get("/issues/7", item).catch((e) => e);
	expect(error).toMatchObject({ kind: "rate-limited" });
	expect(error.retryAt.toISOString()).toBe(until);
	expect(waits).toEqual([]);
});

it("recognizes a secondary rate limit by its words", async () => {
	const { github, client } = setup();
	github.failures.push(
		fail(403, {}, "You have exceeded a secondary rate limit."),
	);
	const error = await client.get("/issues/7", item).catch((e) => e);
	expect(error).toMatchObject({ kind: "rate-limited" });
	expect(error.retryAt.toISOString()).toBe("2027-03-10T12:01:00.000Z");
});

it("refuses an answer that does not have the expected shape", async () => {
	const { github, client } = setup();
	github.failures.push(() => ({
		status: 200,
		headers: {},
		body: { id: "seven" },
	}));
	await expect(client.get("/issues/7", item)).rejects.toThrow(
		"Unexpected answer from GitHub",
	);
});

it("reports what the GraphQL API refuses inside an answer that looks fine", async () => {
	const { github, client } = setup();
	const refuse = (type: string, headers = {}) =>
		github.failures.push(() => ({
			status: 200,
			headers,
			body: { data: null, errors: [{ type, message: "No" }] },
		}));
	const mutate = () =>
		client.mutate("mutation", {}, z.object({})).catch((e) => e);
	refuse("UNPROCESSABLE");
	expect(await mutate()).toMatchObject({ kind: "invalid" });
	refuse("FORBIDDEN");
	expect(await mutate()).toMatchObject({
		kind: "forbidden",
		mayHaveSucceeded: false,
		message: "GitHub refused POST /graphql: No",
	});
	refuse("RATE_LIMITED", {
		"x-ratelimit-remaining": "0",
		"x-ratelimit-reset": "1804683600",
	});
	const limited = await mutate();
	expect(limited).toMatchObject({ kind: "rate-limited" });
	expect(limited.retryAt.toISOString()).toBe("2027-03-10T13:00:00.000Z");
});
