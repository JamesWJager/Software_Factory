/** Invisible, so the text still reads the same. */
const gap = "\u200b";

/**
 * Makes words from an agent or a ticket safe to publish as the factory. They
 * must not close tickets, which happens only after verification, alert people,
 * or pass for something the factory itself wrote. GitHub finds references in
 * many notations, so every one is broken, whatever stands before it.
 */
export function inert(text: string) {
	return text
		.replace(/&(?=#|num;|commat;)/gi, "&amp;")
		.replace(/(#|\bGH-|\/(?:issues|pull|discussions)\/)(?=\d)/gi, `$1${gap}`)
		.replace(/@(?=[\w-])/g, `@${gap}`)
		.replace(/^(?=\s*factory-[\w-]*:)/gim, "> ")
		.replace(/<!--/g, "&lt;!--");
}
