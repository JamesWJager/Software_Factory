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
	github.variables.set("FACTORY_ENABLED", "false");
	expect(await read()).toBe("false");
	github.variables.set("FACTORY_ENABLED", "true");
	expect(await read()).toBe("true");
});

it("does not take an incomplete list for a missing variable", async () => {
	const { github, read } = setup();
	github.failures.push(
		() => undefined,
		() => ({
			status: 200,
			headers: {},
			body: { total_count: 31, variables: [] },
		}),
	);
	for (let i = 0; i < 31; i++) github.variables.set(`A_${i}`, "x");
	await expect(read()).rejects.toThrow("did not list every variable");
});

it("fails when GitHub answers with anything but the list", async () => {
	const { github, read } = setup();
	github.failures.push(() => ({ status: 200, headers: {}, body: {} }));
	await expect(read()).rejects.toThrow("Unexpected answer");
});
