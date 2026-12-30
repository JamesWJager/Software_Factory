import { inspect } from "node:util";

const redacted = "[redacted]";

/** A value that logs, JSON and error messages show only as `[redacted]`. */
export class Secret {
	readonly #value: string;
	constructor(value: string) {
		if (!value.trim()) throw Error("Empty secret");
		this.#value = value;
	}
	/** Call this only where the value leaves for the service it belongs to. */
	reveal() {
		return this.#value;
	}
	toString() {
		return redacted;
	}
	toJSON() {
		return redacted;
	}
	[inspect.custom]() {
		return redacted;
	}
}

const patterns: RegExp[] = [
	// A cut-off key has no end marker, so remove everything after its start.
	/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----|$)/g,
	// Installation tokens can hold several parts joined by dots.
	/\bgh[a-z]_[\w.-]{16,}/g,
	/\bgithub_pat_\w{16,}/g,
	/\bsk-[A-Za-z0-9_-]{16,}/g,
	/\bxox[a-z]-[A-Za-z0-9-]{10,}/g,
	/\b(AKIA|ASIA)[A-Z0-9]{16}\b/g,
	/\beyJ[\w-]+\.[\w-]+\.[\w-]+/g,
	/(?<=\bbearer )[\w.~+/=-]{8,}/gi,
	/(?<=\bbasic )[A-Za-z0-9+/]{8,}={0,2}/gi,
	/(?<=:\/\/[^\s/:@]*:)[^\s/@]+(?=@)/g,
];

/** Every form in which a known secret could appear in text. */
function forms(secret: Secret) {
	const value = secret.reveal();
	const lines = value.split(/\r?\n/).filter(
		// Every key starts and ends alike, so those lines identify none.
		(line) => line.length >= 8 && !line.startsWith("-----"),
	);
	return [value, ...(lines.length > 1 ? lines : [])].flatMap((text) => [
		text,
		encodeURIComponent(text),
		Buffer.from(text).toString("base64"),
		Buffer.from(text).toString("base64url"),
		JSON.stringify(text).slice(1, -1),
	]);
}

/**
 * Removes known secrets, and anything that looks like a common credential, from
 * text that will be stored or shown. It cannot recognize every secret, so keep
 * credentials away from text in the first place.
 */
export function redact(text: string, secrets: Secret[] = []): string {
	const known = [...new Set(secrets.flatMap(forms))].sort(
		(a, b) => b.length - a.length,
	);
	// Patterns go first: removing a known part could hide the rest from them.
	const withoutPatterns = patterns.reduce(
		(result, pattern) => result.replace(pattern, redacted),
		text,
	);
	return known.reduce(
		(result, form) => result.split(form).join(redacted),
		withoutPatterns,
	);
}
