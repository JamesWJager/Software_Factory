/** Shows names from the project as text, never as terminal instructions. */
export const printable = (text: string) =>
	text.replace(
		/[\p{Cc}\p{Cf}\u2028\u2029]/gu,
		(character) =>
			`\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`,
	);
