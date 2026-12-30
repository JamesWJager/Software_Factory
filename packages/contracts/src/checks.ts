/** How a decision of the factory is named on a commit. */
export const checkName = (name: string) => `Factory / ${name}`;
/** The one check a branch rule has to require. It passes last. */
export const mergeCheck = checkName("merge-eligibility");
