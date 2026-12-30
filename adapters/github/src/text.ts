/**
 * Makes words from an agent or a ticket safe to publish as the factory. They
 * must not close tickets, which happens only after verification, alert people,
 * or pass for one of the factory's own trailers.
 */
export function inert(text: string) {
	return text
		.replace(
			/\b(close[sd]?|fix(?:e[sd])?|resolve[sd]?)\b(:?\s+)(?:https?:\/\/github\.com\/[\w.-]+\/[\w.-]+\/(?:issues|pull)\/|(?:[\w.-]+\/[\w.-]+)?#|GH-)(\d+)/gi,
			"$1$2ticket $3",
		)
		.replace(/@(?=[\w-])/g, "@\u200b")
		.replace(/^(?=\s*factory-[\w-]*:)/gim, "> ")
		.replace(/<!--/g, "&lt;!--");
}
