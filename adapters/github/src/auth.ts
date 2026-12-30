import { createPrivateKey, sign } from "node:crypto";
import { z } from "zod";
import type { ProjectConfig } from "../../../packages/config/src/index.js";
import { Secret } from "../../../packages/secrets/src/index.js";
import { GitHubError, type GitHubRequest, type Transport } from "./http.js";

type Level = "read" | "write";
type IdentityName = keyof ProjectConfig["identities"];

/**
 * What each trusted step may do on GitHub, and as whom. Agents get none of this.
 * Implementation and review act as different Apps, because GitHub does not let
 * the author of a pull request approve it.
 */
const purposes = {
	"manage-tickets": {
		identity: "engineering",
		// Ticket records are kept on a Git reference, hence `contents`.
		permissions: { contents: "write", issues: "write" },
	},
	"publish-change": {
		identity: "engineering",
		permissions: { contents: "write", pull_requests: "write" },
	},
	"publish-review": {
		identity: "review",
		permissions: { checks: "write", contents: "read", pull_requests: "write" },
	},
} as const satisfies Record<
	string,
	{ identity: IdentityName; permissions: Record<string, Level> }
>;
export type Purpose = keyof typeof purposes;

/** Reads an App's key from the environment of a trusted job. */
export function loadIdentity(
	config: ProjectConfig,
	name: IdentityName,
	secrets: Record<string, string | undefined>,
) {
	const identity = config.identities[name];
	if (!identity) throw Error(`No ${name} App is configured`);
	const value = secrets[identity.privateKeySecret];
	if (!value?.trim())
		throw Error(`Secret ${identity.privateKeySecret} is not set`);
	try {
		if (createPrivateKey(value).asymmetricKeyType !== "rsa") throw Error();
	} catch {
		throw Error(`Secret ${identity.privateKeySecret} is not a private key`);
	}
	return { appId: identity.appId, privateKey: new Secret(value) };
}

/** A token that proves to GitHub which App is calling, for a few minutes. */
function appToken(appId: number, privateKey: Secret, now: Date) {
	const seconds = Math.floor(now.getTime() / 1000);
	const encode = (part: object) =>
		Buffer.from(JSON.stringify(part)).toString("base64url");
	const unsigned = `${encode({ alg: "RS256", typ: "JWT" })}.${encode({
		// Allow for a clock that runs ahead of GitHub's. The most is ten minutes.
		iat: seconds - 60,
		exp: seconds + 540,
		iss: String(appId),
	})}`;
	const signature = sign(
		"RSA-SHA256",
		Buffer.from(unsigned),
		privateKey.reveal(),
	).toString("base64url");
	return new Secret(`${unsigned}.${signature}`);
}

const installationSchema = z.object({
	id: z.number().int().positive(),
	app_id: z.number().int().positive(),
	suspended_at: z.string().nullish(),
});
const grantSchema = z.object({
	token: z.string().min(1),
	expires_at: z.iso.datetime(),
	permissions: z.record(z.string(), z.string()),
	repository_selection: z.string(),
	repositories: z.array(z.object({ full_name: z.string() })).optional(),
});

async function call<T>(
	transport: Transport,
	request: GitHubRequest,
	schema: z.ZodType<T>,
	now: Date,
): Promise<T> {
	const response = await transport(request);
	if (response.status >= 300) throw GitHubError.from(response, request, now);
	const parsed = schema.safeParse(response.body);
	if (!parsed.success)
		throw Error(`Unexpected answer from GitHub to ${request.path}`);
	return parsed.data;
}

const hour = 3_600_000;
const minute = 60_000;

/**
 * Gets a token for one purpose on the project's own repository. GitHub makes it
 * expire within an hour. Whatever GitHub grants is compared with the request,
 * so a token that reaches further is never used.
 */
export async function authenticate(input: {
	transport: Transport;
	config: ProjectConfig;
	secrets: Record<string, string | undefined>;
	repository: string;
	/** The repository this factory was set up in, from the trusted environment. */
	projectRepository: string;
	purpose: Purpose;
	now: () => Date;
}) {
	const { transport, config, repository, purpose } = input;
	const [owner, name, ...rest] = repository.split("/");
	const valid = /^[\w.-]+$/;
	if (
		repository.toLowerCase() !== input.projectRepository.toLowerCase() ||
		!owner ||
		!name ||
		rest.length ||
		![owner, name].every((part) => valid.test(part) && !/^\.+$/.test(part))
	)
		throw Error(`${repository} is not the project this factory serves`);
	const { identity, permissions } = purposes[purpose];
	const { appId, privateKey } = loadIdentity(config, identity, input.secrets);
	const token = appToken(appId, privateKey, input.now());

	const path = `/repos/${owner}/${name}/installation`;
	const installation = await call(
		transport,
		{ method: "GET", path, token },
		installationSchema,
		input.now(),
	).catch((error) => {
		if (error instanceof GitHubError && error.kind === "not-found")
			throw Error(`The ${identity} App is not installed on ${repository}`);
		throw error;
	});
	if (installation.app_id !== appId)
		throw Error("GitHub answered for an unexpected App");
	if (installation.suspended_at)
		throw Error(`The ${identity} App is suspended on ${repository}`);

	const needed = Object.entries(permissions)
		.map(([permission, level]) => `${permission}: ${level}`)
		.join(", ");
	const incomplete = `The ${identity} App must be installed with ${needed}`;
	const grant = await call(
		transport,
		{
			method: "POST",
			path: `/app/installations/${installation.id}/access_tokens`,
			token,
			body: { repositories: [name], permissions },
		},
		grantSchema,
		input.now(),
	).catch((error) => {
		if (error instanceof GitHubError && error.kind === "invalid")
			throw Error(incomplete);
		throw error;
	});
	const requested = new Map<string, string>(Object.entries(permissions));
	const lifetime = new Date(grant.expires_at).getTime() - input.now().getTime();
	const granted = grant.repositories?.map((r) => r.full_name.toLowerCase());
	const isBroader = ([permission, level]: [string, string]) => {
		const wanted = requested.get(permission);
		// GitHub always adds read access to metadata.
		if (wanted === undefined)
			return !(permission === "metadata" && level === "read");
		return level !== "read" && level !== wanted;
	};
	if (
		grant.repository_selection !== "selected" ||
		granted?.length !== 1 ||
		granted[0] !== repository.toLowerCase() ||
		lifetime <= 0 ||
		lifetime > hour + minute ||
		Object.entries(grant.permissions).some(isBroader)
	)
		throw Error("GitHub granted different access than requested");
	if ([...requested].some(([name, level]) => grant.permissions[name] !== level))
		throw Error(incomplete);
	return {
		repository: `${owner}/${name}`,
		identity,
		token: new Secret(grant.token),
		expiresAt: new Date(grant.expires_at),
	};
}
export type Access = Awaited<ReturnType<typeof authenticate>>;
