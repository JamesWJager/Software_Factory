# Let an admin clear a pull request that the factory did not open

Builds on [trusted status checks](0004-review-enforcement.md) and [approvals through named Apps](0011-approvals-through-named-apps.md).

The merge rule requires a check that the factory reports only on its own pull requests, so one that a person opens waited forever. The only way out was to turn the rule off and on again. While it is off, GitHub holds back nothing at all, the factory's unfinished work included. Now an admin adds the label `skip-factory-review`, and the review App reports the check as passed for that one commit. We call this a clearance. [How it works](../ticket-lifecycle.md#pull-requests-by-people) and [who counts](../security.md#clearances) are described elsewhere.

**It gives nobody new power.** Only an admin of the repository counts, because they could switch the rule off anyway. That is not true for a rule that comes from the organization, so a clearance does not get past one. An App that acts for an admin does not count either, not even one that may approve tickets. Approving a ticket only starts work that is reviewed later, and here nothing comes after it.

**It is on in every project with a review App, without a setting.** An opt-in would protect against nobody: whoever can use the label can also switch the rule off, and that is the less careful way. A project that wants no clearances adds none.

**It covers one commit.** GitHub's history of a label does not name the commit. Only the event that GitHub sends at that moment does, so only the run for that event can give a clearance. We first wanted to compare the times of the label and the push instead. But somebody can push a commit to another branch early, and move the pull request to it after the label. The factory takes the label off when it no longer covers the latest commit, because GitHub reports nothing when somebody adds a label that is already there.

**It has the same limits as the rest.** The project's own checks still count. Merges that are [paused](../security.md#pauses) stay paused, because a pause would otherwise miss every cleared commit. The factory's own pull requests are left out, and so is any other with a commit that an agent made or the factory decided on, because a check belongs to a commit. Somebody can still build on such a commit and have an admin clear the result. That is then a person's work, and the check says that the factory did not review it.

Some cases were open questions:

| Case | Result |
| --- | --- |
| A fork | It works the same way. If GitHub holds its workflows back, the check waits until somebody approves them. Where no workflow has run on the commit yet, GitHub may not say when it was pushed. The label then comes off once, and counts when it is added again |
| A draft | It works the same way, and GitHub does not merge drafts |
| A change to the factory's files or workflow | It works the same way. Updates of the factory are such changes, and they are the reason for this decision |
| Another base branch | It does not count, because the rule protects only the default branch |
| The factory is switched off, or its workflow is disabled | The label does nothing, as with every other operation. The rule goes on holding pull requests back, and an admin can turn it off |

The check on the commit is the record of a clearance, with the admin's name, and GitHub keeps the label's history. The cost is one more trigger in each project's workflow: a pull request that gets this label or loses it. Neither App needs a new permission. An installed project gets it with its next update, and that update still needs the old way around the rule.

The [automatic merges planned for v0.2.0](../specs/v0.2.0.md) stay limited to the factory's own pull requests. A person merges a cleared one.
