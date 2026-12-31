/** How a decision of the factory is named on a commit. */
export const checkName = (name: string) => `Factory / ${name}`;
/** One check that the project itself runs on a commit. */
export type ProjectCheck = {
	name: string;
	state: "passed" | "failed" | "pending";
	/** What it says about its result. Code of the change can write this. */
	detail: string;
};
/** The one check a branch rule has to require. It passes last. */
export const mergeCheck = checkName("merge-eligibility");
