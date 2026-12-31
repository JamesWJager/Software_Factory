import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	claudeCode,
	claudeCodeVersion,
} from "../../../adapters/claude-code/src/index.js";
import { authenticate } from "../../../adapters/github/src/auth.js";
import { createClient } from "../../../adapters/github/src/client.js";
import { fetchTransport } from "../../../adapters/github/src/http.js";
import { loadProjectConfig } from "../../../packages/config/src/index.js";
import { loggable } from "../../../packages/contracts/src/index.js";
import { configPath } from "../../../packages/installation/src/index.js";
import { findFactoryRoot } from "../../../packages/registry/src/index.js";
import { redact, Secret } from "../../../packages/secrets/src/index.js";
import {
	type Connect,
	decide,
	providerSecret,
	publish,
	runAgent,
	trustedSecrets,
} from "./stages.js";

const environment = process.env;

const factoryRoot = () =>
	findFactoryRoot(dirname(fileURLToPath(import.meta.url)));

const connect: Connect = async (purpose) => {
	const repository = environment.GITHUB_REPOSITORY ?? "";
	const config = loadProjectConfig(
		join(environment.GITHUB_WORKSPACE ?? "", configPath),
	);
	const { engineering, review } = config.identities;
	const { token, login } = await authenticate({
		transport: fetchTransport,
		config,
		// The workflow hands keys over under fixed names, whatever the secrets'.
		secrets: {
			...(engineering && {
				[engineering.privateKeySecret]: environment.FACTORY_ENGINEERING_KEY,
			}),
			...(review && {
				[review.privateKeySecret]: environment.FACTORY_REVIEW_KEY,
			}),
		},
		repository,
		projectRepository: repository,
		purpose,
		now: () => new Date(),
	});
	return {
		client: createClient({ transport: fetchTransport, repository, token }),
		login,
	};
};

const stages: Record<string, () => Promise<string>> = {
	decide: () => decide({ factoryRoot: factoryRoot(), environment, connect }),
	agent: () =>
		runAgent({
			environment,
			provider: claudeCode({ credential: providerSecret }),
		}),
	publish: () => publish({ factoryRoot: factoryRoot(), environment, connect }),
	/** Which version of the provider's command the agent's job has to install. */
	"provider-version": async () => claudeCodeVersion,
};

/** Keeps keys out of the log, and words from tickets from acting as commands. */
function log(text: string) {
	const secrets = [...trustedSecrets, providerSecret].flatMap((name) =>
		environment[name] ? [new Secret(environment[name])] : [],
	);
	return loggable(redact(text, secrets));
}

try {
	const [name = ""] = process.argv.slice(2);
	const stage = Object.hasOwn(stages, name) ? stages[name] : undefined;
	if (!stage)
		throw Error(`Usage: main.js <${Object.keys(stages).join(" | ")}>`);
	console.log(log(await stage()));
} catch (error) {
	console.error(log(error instanceof Error ? error.message : String(error)));
	process.exitCode = 1;
}
