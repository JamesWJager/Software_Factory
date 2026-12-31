import type { Secret } from "../../../packages/secrets/src/index.js";

export type CredentialCheck = "works" | "refused" | "unknown";

/** What a Claude credential is, from how it starts and how long it is. */
export function credentialKind(
	text: string,
): "api-key" | "subscription" | undefined {
	if (/^sk-ant-oat[\w-]{60,}$/.test(text)) return "subscription";
	// The keys of an organization's administrator cannot run a model.
	return /^sk-ant-(?!admin)[\w-]{40,}$/.test(text) ? "api-key" : undefined;
}

/**
 * Asks Anthropic for the list of models, which runs none and costs nothing. A
 * subscription token is made for Claude Code alone, so nothing here can tell
 * whether it works.
 */
export async function checkCredential(
	credential: Secret,
	send: typeof fetch = fetch,
): Promise<CredentialCheck> {
	if (credentialKind(credential.reveal()) !== "api-key") return "unknown";
	try {
		const { status } = await send(
			"https://api.anthropic.com/v1/models?limit=1",
			{
				headers: {
					"x-api-key": credential.reveal(),
					"anthropic-version": "2023-06-01",
				},
				// A redirect could carry the key to another address.
				redirect: "error",
				signal: AbortSignal.timeout(30_000),
			},
		);
		if (status === 200) return "works";
		return status === 401 ? "refused" : "unknown";
	} catch {
		return "unknown";
	}
}
