# Let an admin clear a pull request that the factory did not open

Builds on [trusted status checks](0004-review-enforcement.md) and [approvals through named Apps](0011-approvals-through-named-apps.md).

The merge rule requires a check that the factory reports only on its own pull requests, so one that a person opens waited forever. The only way out was to turn the rule off and on again. While it is off, GitHub holds back nothing at all, the factory's unfinished work included. Now an admin adds the label `skip-factory-review`, and the review App reports the check as passed for that one commit. We call this a clearance. [How it works](../ticket-lifecycle.md#pull-requests-by-people) and [who counts](../security.md#clearances) are described elsewhere.

**It gives nobody new power.** Only an admin of the repository counts, because they could switch the rule off anyway. That is not true for a rule that comes from the organization, so a clearance does not get past one. An App that acts for an admin does not count either, not even one that may approve tickets. Approving a ticket only starts work that is reviewed later, and here nothing comes after it.

**It is on in every project with a review App, without a setting.** An opt-in would protect against nobody: whoever can use the label can also switch the rule off, and that is the less careful way. A project that wants no clearances adds none.

**It covers one commit.** GitHub's history of a label does not name the commit. But GitHub also keeps a [log](https://docs.github.com/en/rest/repos/repos#list-repository-activities) of every move of a branch, with the time and the commit. The label covers a commit only if the branch already had it when the label was added, and has not moved since. Comparing the label with the time when the commit was pushed would not be enough. Somebody can push a commit to another branch early, and move the pull request to it after the label. The log shows that move. A pull request that was closed and opened again since needs the label again, because its page does not show what was pushed meanwhile.

A fork has a log of its own, but its owner can give the fork's name to another repository while the factory reads. So for a fork, and wherever the log does not show the commit, only the event that GitHub sends with the label counts. The factory takes the label off when it no longer covers the latest commit, because GitHub reports nothing when somebody adds a label that is already there.

**It has the same limits as the rest.** The project's own checks still count. Merges that are [paused](../security.md#pauses) stay paused, because a pause would otherwise miss every cleared commit. The factory's own pull requests are left out, and so is any other with a commit that an agent made or the factory decided on, because a check belongs to a commit. Somebody can still build on such a commit and have an admin clear the result. That is then a person's work, and the check says that the factory did not review it.

Some cases were open questions:

| Case | Result |
| --- | --- |
| A fork | In a private repository it works the same way. In a public one [the event never comes](#where-github-blocks-the-event), so the label comes off and a comment says what to do instead. If GitHub holds its workflows back, the check waits until somebody approves them. Where no workflow has run on the commit yet, GitHub may not say when it was pushed. The label then comes off once, and counts when it is added again |
| A draft | It works the same way, and GitHub does not merge drafts |
| A change to the factory's files or workflow | It works the same way. Updates of the factory are such changes, and they are the reason for this decision |
| Another base branch | It does not count, because the rule protects only the default branch |
| The factory is switched off, or its workflow is disabled | The label does nothing at that time, as with every other operation. Once the factory runs again, it counts if the pull request still has the same commit. The rule goes on holding pull requests back, and an admin can turn it off |

## Where GitHub blocks the event

Since December 2, 2026, GitHub [blocks](https://github.blog/changelog/2026-11-02-pull_request_target-blocked-by-default-december-2) `pull_request_target` in public repositories. The first version of clearances needed that event, so the label did nothing there. With the log it needs no event to be right, only to be quick. Without one, the factory looks when somebody comments, when a workflow that the project names ends, or within the hour. The hourly look also takes clearances back from commits that a branch had before, and from pull requests that were closed, because nobody else reports those.

An owner can allow the event again with a policy for GitHub Actions. We don't ask for that. GitHub blocks the event because many projects use it in an unsafe way, and the policy would be a second security setting to look after, only to save some minutes. The factory's own workflow is safe with it, because it never runs code of a pull request, so an owner who wants the speed can allow it.

A small second workflow could start with the event `pull_request`, without any secret, and its end could start the factory. If it replaced the blocked event, the factory would be quick in every project, and GitHub would list no failed runs. It adds a file to each project and a run to each event, so it can come later if people miss it.

The check on the commit is the record of a clearance, with the admin's name, and GitHub keeps the label's history. The cost is one more trigger in each project's workflow: a pull request that gets this label or loses it. Neither App needs a new permission. An installed project gets it with its next update, and that update still needs the old way around the rule.

The [automatic merges planned for v0.2.0](../specs/v0.2.0.md) stay limited to the factory's own pull requests. A person merges a cleared one, or the [setup guide](0015-guided-setup.md) does it on their yes, for its own files only.
