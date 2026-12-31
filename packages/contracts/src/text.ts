/** Joins as many entries as fit, and says how many it leaves out. */
export function joinWithin(
	entries: string[],
	limit: number,
	leftOut: (count: number) => string,
): string {
	const separator = "\n\n";
	let length = 0;
	const fitting = entries.findIndex((entry) => {
		length += entry.length + separator.length;
		return length > limit;
	});
	return fitting === -1
		? entries.join(separator)
		: [...entries.slice(0, fitting), leftOut(entries.length - fitting)].join(
				separator,
			);
}
