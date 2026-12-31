# Have a trusted release evaluate its successor

**Proposed for v1.0.0.** Builds on [Agent isolation](0006-agent-isolation.md), [pinned entry points](0010-thin-entry-points.md) and [commit-specific evidence](0004-review-enforcement.md).

A pull request to this repository can change the reviewer, the meaning of a pass, and the code that publishes a release. Running the proposed version against itself helps find bugs. It also lets the proposed change decide which bugs count. Keeping self-maintenance permanently manual would avoid that dependency but leave the most sensitive use of the factory untested.

An owner selects a previously reviewed release to evaluate the candidate. The trusted workflow loads that evaluator and its governing rules from outside the change. Record both revisions, the effective policy and the evidence. Candidate code can run isolated tests and demonstrate the upgrade in an unrelated reference project. It cannot issue the deciding check, receive release credentials or replace the evaluator. An incompatible predecessor hands the decision to humans instead of delegating to the candidate.

Independent review and an explicit human decision move trust to a new revision. Publishing a version leaves every consumer's pin unchanged. The first bootstrap uses independent manual review because there is no trusted predecessor.

This costs a second installation and a compatibility rehearsal. Keep an owner-operated way to disable automation, preserve current records and restore compatible tooling. Reverting the binary alone can strand newer records, as [approvals through Apps](0011-approvals-through-named-apps.md) illustrate. Demonstrate recovery with automation unavailable before accepting the [stable release](../specs/v1.0.0.md).
