# Let an admin clear a pull request that the factory did not open

Builds on [trusted status checks](0004-review-enforcement.md), [thin entry points](0010-thin-entry-points.md) and [approvals through named Apps](0011-approvals-through-named-apps.md).

The merge rule requires a check that the factory reports only on its own pull requests, so one that a person opens waited forever. The only way out was to turn the rule off and on again. While it is off, GitHub holds back nothing at all, the factory's unfinished work included. Now an admin adds the label `skip-factory-review`, and the review App reports the check as passed for that one commit. We call this a clearance. The rule stays on.

**It gives nobody new power.** Only an admin of the repository counts, because they could switch the rule off anyway. That is not true for a rule that comes from the organization, so a clearance does not get past one. Someone with write access does not count, and neither does an App or a bot, also not one that acts for an admin or that [may approve tickets](../configuration.md#let-an-app-approve-work-for-you). The factory reads from GitHub who added the label. As with every label, GitHub does not tell a person from a tool that uses their personal token or the `gh` command.

**It is on in every project with a review App, without a setting.** An opt-in would protect against nobody: whoever could use the label could also set the option or switch the rule off, and that is the less careful way. A project that wants no clearances adds none.

**It covers one commit.** GitHub's history of a label does not name the commit. Only the event that GitHub sends at that moment does, so only the run for that event can give a clearance. The commit must also have reached GitHub before the label. We first wanted to compare those two times alone. But somebody can push a commit to another branch early, and move the pull request to it after the label. The remaining gap is small: an admin who looks at an old page and adds the label right after somebody's push clears the commit that they did not see. The check names its commit, so look at the latest changes before you merge.

**The project's own checks still have to pass.** So does everything else that GitHub requires. Merges that are [paused](../security.md#pauses) stay paused, because a pause would otherwise miss every cleared commit. A person who wants to merge a repair ends the pause first.

**The factory's own pull requests are left out.** A check belongs to a commit, so this includes another pull request with the same commit. Agents' work always goes through its reviews and approvals.

What happens in the other cases:

| Case | Result |
| --- | --- |
| The label does not count | The factory takes it off, and a comment says why |
| A new commit | The factory takes the label off, so that somebody can add it again. GitHub reports nothing when a label is added that is already there |
| The label is taken off, the pull request is closed, or the admin is none any more | The check changes to failed |
| A fork | It works the same way. If GitHub holds its workflows back, the check waits until somebody approves them |
| A draft | It works the same way, and GitHub does not merge drafts |
| A change to the factory's files or workflow | It works the same way. Updates of the factory are such changes, and an admin has to look at them anyway |
| Another base branch | It does not count, because the rule protects only the default branch |

The check on the commit is the record of a clearance, with the admin's name, and GitHub keeps the label's history. The [audit records](../security.md#audit-records) hold tickets only, and there is no ticket.

The cost is one more trigger in each project's workflow: a pull request that gets this label or loses it. It needs no new permission of either App. An installed project gets it with its next update, and that update still needs the old way around the rule.

The [automatic merges planned for v0.2.0](../specs/v0.2.0.md) stay limited to the factory's own pull requests. A cleared one is always merged by a person.
