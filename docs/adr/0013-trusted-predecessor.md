# Have a trusted release evaluate its successor

**Proposed for v1.0.0, with [limited use before](#until-v100).** Builds on [Agent isolation](0006-agent-isolation.md), [pinned entry points](0010-thin-entry-points.md) and [commit-specific evidence](0004-review-enforcement.md).

A pull request to this repository can change the reviewer, the meaning of a pass, and the code that publishes a release. Running the proposed version against itself helps find bugs. It also lets the proposed change decide which bugs count. Keeping self-maintenance permanently manual would avoid that dependency but leave the most sensitive use of the factory untested.

An owner selects a previously reviewed release to evaluate the candidate. The trusted workflow loads that evaluator and its governing rules from outside the change. Record both revisions, the effective policy and the evidence. Candidate code can run isolated tests and demonstrate the upgrade in an unrelated reference project. It cannot issue the deciding check, receive release credentials or replace the evaluator. An incompatible predecessor hands the decision to humans instead of delegating to the candidate.

Independent review and an explicit human decision move trust to a new revision. Publishing a version leaves every consumer's pin unchanged. The first bootstrap uses independent manual review because there is no trusted predecessor.

This costs a second installation and a compatibility rehearsal. Keep an owner-operated way to disable automation, preserve current records and restore compatible tooling. Reverting the binary alone can strand newer records, as [approvals through Apps](0011-approvals-through-named-apps.md) illustrate. Demonstrate recovery with automation unavailable before accepting the [stable release](../specs/v1.0.0.md).

## Until v1.0.0

The factory can work on small tickets of its own repository from v0.2.0 on. That finds faults in a real project much earlier than waiting would. It proves nothing about trust, because no release has been accepted as an evaluator yet. So this is the manual bootstrap from above, and these limits keep it that way:

- **A fixed version:** the owner picks the commit that runs, and only the owner moves it. A pull request cannot change the version that reviews it.
- **The `enterprise` profile:** every change needs the owner's approval. The `team` profile recognizes protected files by their names. Here it would miss most of the code that decides what may be merged.
- **Level 3 at most:** the owner merges. Automatic merging stays off in this repository.
- **No merge rule yet:** the factory reports only on its own pull requests, so the rule would block everybody else's. It can go on once those have a way through, and [clearances](0016-clearances.md) are meant to be one. GitHub [blocks the event they depend on](https://github.blog/changelog/2026-11-02-pull_request_target-blocked-by-default-december-2/) in public repositories by default, so that does not hold here yet. The guide offers the rule in this repository only when they work.
- **Small tickets only:** the owner leaves out work that decides what the factory may start, publish or merge.
- **Advice only:** a review by the factory does not replace the owner's own. It is no evidence for a release either.

The owner can stop all of it by disabling the workflow or removing the factory. v1.0.0 still has to add a trusted release that judges its successor, a separate reference project, and recovery without automation.
