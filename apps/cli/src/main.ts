import { registry } from "../../../packages/registry/src/index.js";

try {
	const [command, name] = process.argv.slice(2);
	const result = registry(process.cwd());
	if (command === "validate")
		console.log(
			`Validated ${result.agents.length} agents and ${result.skills} skills at ${result.revision}`,
		);
	else if (command === "list")
		console.log(result.agents.map((a) => a.name).join("\n"));
	else if (command === "inspect") {
		const member = result.agents.find((a) => a.id === name);
		if (!member) throw Error(`Unknown agent: ${name}`);
		console.log(JSON.stringify(member, null, 2));
	} else throw Error("Usage: validate | list | inspect <agent-id>");
} catch (error) {
	console.error(error instanceof Error ? error.message : String(error));
	process.exitCode = 1;
}
