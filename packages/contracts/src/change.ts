/**
 * A change that trusted code checked. `tree` is the exact result it checked, so
 * publishing can prove that nothing else reaches the repository.
 */
export type Change = {
	/** The commit the change starts from, and the parent of the new one. */
	base: string;
	/** A commit that this one merges into the branch. The files differ from it. */
	merge?: string;
	tree: string;
	files: {
		path: string;
		mode: "100644" | "100755";
		/** Nothing when the file is deleted. */
		content: Buffer | null;
	}[];
};
