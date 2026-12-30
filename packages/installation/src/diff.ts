/** A line diff showing the whole file, for the short files the factory writes. */
export function lineDiff(before: string, after: string): string {
	const lines = (text: string) =>
		text === "" ? [] : text.replace(/\n$/, "").split("\n");
	const from = lines(before);
	const to = lines(after);
	// common[i][j]: length of the longest shared run of lines after i and j.
	const common = Array.from({ length: from.length + 1 }, () =>
		new Array<number>(to.length + 1).fill(0),
	);
	const at = (i: number, j: number) => common[i]?.[j] ?? 0;
	for (let i = from.length - 1; i >= 0; i--)
		for (let j = to.length - 1; j >= 0; j--)
			(common[i] as number[])[j] =
				from[i] === to[j]
					? at(i + 1, j + 1) + 1
					: Math.max(at(i + 1, j), at(i, j + 1));
	const output: string[] = [];
	let i = 0;
	let j = 0;
	while (i < from.length || j < to.length) {
		if (i < from.length && j < to.length && from[i] === to[j]) {
			output.push(` ${from[i]}`);
			i++;
			j++;
		} else if (
			i < from.length &&
			(j >= to.length || at(i + 1, j) >= at(i, j + 1))
		)
			output.push(`-${from[i++]}`);
		else output.push(`+${to[j++]}`);
	}
	return output.join("\n");
}
