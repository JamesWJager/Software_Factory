/** How a decision of the factory is named on a commit. */
export const checkName = (name: string) => `Factory / ${name}`;
/**
 * How a check of the project ended. `skipped` did not run, so it shows nothing.
 * `stopped` ended without a result, which is no fault of the change.
 */
export const checkStates = [
	"passed",
	"failed",
	"pending",
	"skipped",
	"stopped",
] as const;
/** One check that the project itself runs on a commit. */
export type ProjectCheck = {
	name: string;
	state: (typeof checkStates)[number];
	/** What it says about its result. Code of the change can write this. */
	detail: string;
};
/** The one check a branch rule has to require. It passes last. */
export const mergeCheck = checkName("merge-eligibility");
/**
 * The label with which an admin gives a pull request that is not the factory's a
 * clearance: it can be merged although the factory did not review it.
 */
export const clearingLabel = "skip-factory-review";
