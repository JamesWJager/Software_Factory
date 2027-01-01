import { expect, it } from "vitest";
import { FakeGitHub } from "../../../tests/support/fake-github.js";
import { permitted } from "../../../tests/support/permitted.js";
import { createClient } from "./client.js";
import { readVariable } from "./variables.js";

const setup = () => {
	const github = new FakeGitHub();
	const client = createClient({
		transport: permitted(github, "read-switches"),
		repository: github.repository,
		wait: async () => {},
	});
	return { github, read: () => readVariable(client, "FACTORY_ENABLED") };
};

it("reads the value a variable has now", async () => {
	const { github, read } = setup();
	expect(await read()).toBeUndefined();
	for (const value of ["false", "true"]) {
		github.variables.put("FACTORY_ENABLED", value);
		expect(await read()).toEqual({ value, changedAt: expect.any(Date) });
	}
});

it("does not take a refusal to look for a missing variable", async () => {
	const { github, read } = setup();
	const answer = (status: number, body: object) => () => ({
		status,
		headers: {},
		body,
	});
	const missing = answer(404, { message: "Not Found" });
	github.failures.push(missing, missing);
	await expect(read()).rejects.toThrow("404");
	github.failures.push(missing, answer(200, {}));
	await expect(read()).rejects.toThrow("Unexpected answer");
	// The list knows better than an answer that came from a fault.
	for (let i = 0; i < 70; i++) github.variables.put(`A_${i}`, "x");
	github.variables.put("FACTORY_ENABLED", "false");
	github.failures.push(missing);
	expect(await read()).toMatchObject({ value: "false" });
});
