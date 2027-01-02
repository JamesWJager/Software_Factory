import { createPrivateKey, sign } from "node:crypto";
import { z } from "zod";
import type { ProjectConfig } from "../../../packages/config/src/index.js";
import { Secret } from "../../../packages/secrets/src/index.js";
import {
	exchange,
	GitHubError,
	parseRepository,
	type Transport,
} from "./http.js";

export type Level = "read" | "write";
export type IdentityName = keyof ProjectConfig["identities"];

/**
 * What each trusted step may do on GitHub, and as whom. Agents get none of this.
 * Implementation and review act as different Apps, because GitHub does not let
 * the author of a pull request approve it.
 */
export const purposes = {
	"manage-tickets": {
		identity: "engineering",
		// Ticket records are kept on a Git reference, hence `contents`.
		permissions: { contents: "write", issues: "write" },
	},
	"publish-change": {
		identity: "engineering",
		permissions: { contents: "write", pull_requests: "write" },
	},
	/** Reads what the project's checks say after a merge. */
	"read-results": {
		identity: "engineering",
		permissions: { checks: "read", contents: "read", statuses: "read" },
	},
	/** Reads the switches. Nothing of the factory may ever change one. */
	"read-switches": {
		identity: "engineering",
		permissions: { actions_variables: "read" },
	},
	"publish-review": {
		identity: "review",
		permissions: {
			checks: "write",
			contents: "read",
			pull_requests: "write",
			statuses: "read",
		},
	},
} as const satisfies Record<
	string,
	{ identity: IdentityName; permissions: Record<string, Level> }
>;
export type Purpose = keyof typeof purposes;

/** Every permission one App needs, for all its purposes together. */
export function appPermissions(identity: IdentityName) {
	const needed = new Map<string, Level>();
	for (const purpose of Object.values(purposes)) {
		if (purpose.identity !== identity) continue;
		for (const [name, level] of Object.entries(purpose.permissions))
			if (needed.get(name) !== "write") needed.set(name, level);
	}
	return Object.fromEntries([...needed].sort(([a], [b]) => (a < b ? -1 : 1)));
}

/** How GitHub's pages name the permissions the factory needs. */
const permissionNames: Record<string, string> = {
	actions_variables: "Variables",
	checks: "Checks",
	contents: "Contents",
	issues: "Issues",
	pull_requests: "Pull requests",
	statuses: "Commit statuses",
};
const levelNames = { read: "Read-only", write: "Read and write" };
/** Lists permissions with the words a person finds on GitHub's pages. */
export const namedPermissions = (permissions: Record<string, Level>) =>
	Object.entries(permissions)
		.map(
			([name, level]) =>
				`${permissionNames[name] ?? name}: ${levelNames[level]}`,
		)
		.join(", ");

/** What a job says when GitHub does not let an App do its part. */
const lacksPermissions = (
	identity: IdentityName,
	permissions: Record<string, Level>,
	repository: string,
) =>
	`The ${identity} App needs these repository permissions: ${namedPermissions(permissions)}. Add what is missing on the page of the App, and accept it where the App is installed on ${repository}.`;
const notReady = (
	identity: IdentityName,
	state: "not installed" | "suspended",
	repository: string,
) => `The ${identity} App is ${state} on ${repository}`;

/** Why GitHub did not let an App do its part. */
export type Refusal = { identity: IdentityName } & (
	| { state: "lacks permissions"; permissions: Record<string, Level> }
	| { state: "not installed" | "suspended" }
);
/**
 * Finds that in the words of a job, for somebody who has to do something about
 * it. Anybody can write such words, so it knows only what an App really needs.
 */
export function refusalIn(text: string): Refusal | undefined {
	const [, name, state, list] =
		/The (engineering|review) App (?:is (not installed|suspended) on |needs these repository permissions: ([^.]+)\.)/.exec(
			text,
		) ?? [];
	if (!name) return undefined;
	const identity = name as IdentityName;
	if (state) return { identity, state: state as "not installed" | "suspended" };
	const needed = appPermissions(identity);
	const names = (list ?? "")
		.split(", ")
		.map((entry) => entry.replace(/: (Read-only|Read and write)$/, ""));
	const found = Object.entries(needed).filter(([key]) =>
		names.includes(permissionNames[key] ?? key),
	);
	return found.length === names.length
		? {
				identity,
				state: "lacks permissions",
				permissions: Object.fromEntries(found),
			}
		: undefined;
}

/** Whether a text is a whole private key of the kind GitHub gives an App. */
export function isAppKey(text: string) {
	try {
		return createPrivateKey(text).asymmetricKeyType === "rsa";
	} catch {
		return false;
	}
}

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
	if (!isAppKey(value))
		throw Error(`Secret ${identity.privateKeySecret} is not a private key`);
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
	app_slug: z.string().min(1),
	suspended_at: z.string().nullish(),
});
const reachSchema = installationSchema.extend({
	permissions: z.record(z.string(), z.string()),
	repository_selection: z.string(),
});
const grantSchema = z.object({
	token: z.string().min(1),
	expires_at: z.iso.datetime(),
	permissions: z.record(z.string(), z.string()),
	repository_selection: z.string(),
	repositories: z.array(z.object({ full_name: z.string() })).optional(),
});

/** What an App with these permissions lacks to act as this identity. */
export const missingPermissions = (
	identity: IdentityName,
	granted: Record<string, string>,
) =>
	Object.fromEntries(
		Object.entries(appPermissions(identity)).filter(
			([name, level]) => granted[name] !== level && granted[name] !== "write",
		),
	);

export type AppCheck =
	| { status: "wrong-key" | "unknown-app" | "not-installed" | "suspended" }
	| {
			status: "installed";
			slug: string;
			/** What its owner lets it do there, as GitHub names it. */
			permissions: Record<string, string>;
			/** Whether its owner gave it every repository of the account. */
			isEverywhere: boolean;
	  };

/**
 * Signs in as an App to see whether a key belongs to it and how it is installed
 * on a repository. It gets no token and changes nothing. The key only signs the
 * request, so it never leaves this computer.
 */
export async function checkApp(input: {
	transport: Transport;
	appId: number;
	privateKey: Secret;
	repository: string;
	now: () => Date;
}): Promise<AppCheck> {
	const { transport, appId, privateKey, repository, now } = input;
	const { owner, name } = parseRepository(repository);
	const token = appToken(appId, privateKey, now());
	const path = `/repos/${owner}/${name}/installation`;
	const found = await exchange(
		transport,
		{ method: "GET", path, token },
		reachSchema,
		now(),
	).catch((error) => {
		if (!(error instanceof GitHubError)) throw error;
		if (error.kind === "unauthorized") return "wrong-key" as const;
		if (error.kind === "not-found") return "not-installed" as const;
		throw error;
	});
	if (found === "not-installed") {
		// GitHub answers the same for an App that somebody deleted.
		const exists = await exchange(
			transport,
			{ method: "GET", path: "/app", token },
			z.object({ id: z.literal(appId) }),
			now(),
		).catch((error) => {
			if (
				error instanceof GitHubError &&
				(error.kind === "unauthorized" || error.kind === "not-found")
			)
				return undefined;
			throw error;
		});
		return { status: exists ? "not-installed" : "unknown-app" };
	}
	if (typeof found === "string") return { status: found };
	const { data } = found;
	if (data.app_id !== appId)
		throw Error("GitHub answered for an unexpected App");
	if (data.suspended_at) return { status: "suspended" };
	return {
		status: "installed",
		slug: data.app_slug,
		permissions: data.permissions,
		isEverywhere: data.repository_selection === "all",
	};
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
	if (repository.toLowerCase() !== input.projectRepository.toLowerCase())
		throw Error(`${repository} is not the project this factory serves`);
	const { owner, name } = parseRepository(repository);
	const { identity, permissions } = purposes[purpose];
	const { appId, privateKey } = loadIdentity(config, identity, input.secrets);
	const token = appToken(appId, privateKey, input.now());

	const path = `/repos/${owner}/${name}/installation`;
	const { data: installation } = await exchange(
		transport,
		{ method: "GET", path, token },
		installationSchema,
		input.now(),
	).catch((error) => {
		if (error instanceof GitHubError && error.kind === "not-found")
			throw Error(notReady(identity, "not installed", repository));
		throw error;
	});
	if (installation.app_id !== appId)
		throw Error("GitHub answered for an unexpected App");
	if (installation.suspended_at)
		throw Error(notReady(identity, "suspended", repository));

	const incomplete = lacksPermissions(identity, permissions, repository);
	const { data: grant } = await exchange(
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
		/** The name under which the App acts on GitHub. */
		login: `${installation.app_slug}[bot]`,
		token: new Secret(grant.token),
		expiresAt: new Date(grant.expires_at),
	};
}
export type Access = Awaited<ReturnType<typeof authenticate>>;
