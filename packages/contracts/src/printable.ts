/** Shows names from the project as text, never as terminal instructions. */
export const printable = (text: string) =>
	text.replace(
		/[\p{Cc}\p{Cf}\u2028\u2029]/gu,
		(character) =>
			`\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`,
	);

/**
 * Text for the log of a workflow. GitHub obeys lines with these signs, wherever
 * their words come from.
 */
export const loggable = (text: string) =>
	text
		.replace(/::|##\[/g, (signs) => [...signs].join(" "))
		.split("\n")
		.map(printable)
		.join("\n  ");
