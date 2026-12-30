import {
	loadProjectConfig,
	projectConfigJsonSchema,
} from "../../../packages/config/src/index.js";
import { discoverRepository } from "../../../packages/discovery/src/index.js";
import {
	approvalCategories,
	effectivePermissions,
} from "../../../packages/policy/src/index.js";
import { registry } from "../../../packages/registry/src/index.js";

try {
	const [command, name] = process.argv.slice(2);
	if (command === "config-validate") {
		loadProjectConfig(name ?? ".factory/config.yml");
		console.log("Validated project configuration");
	} else if (command === "permissions") {
		const config = loadProjectConfig(name ?? ".factory/config.yml");
		console.log(
			JSON.stringify(
				{
					securityProfile: config.securityProfile,
					autonomyLevel: config.autonomyLevel,
					permissions: effectivePermissions(config),
					humanApproval: approvalCategories(config),
				},
				null,
				2,
			),
		);
	} else if (command === "discover") {
		console.log(
			JSON.stringify(discoverRepository(name ?? process.cwd()), null, 2),
		);
	} else if (command === "config-schema") {
		console.log(JSON.stringify(projectConfigJsonSchema(), null, 2));
	} else {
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
		} else
			throw Error(
				"Usage: validate | list | inspect <agent-id> | config-validate [path] | config-schema | permissions [path] | discover [path]",
			);
	}
} catch (error) {
	console.error(error instanceof Error ? error.message : String(error));
	process.exitCode = 1;
}
