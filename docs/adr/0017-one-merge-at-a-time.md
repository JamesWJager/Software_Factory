# Merge one pull request at a time, from a saved plan

Builds on [trusted status checks](0004-review-enforcement.md), [state on a Git reference](0009-state-on-a-git-reference.md) and [one update at a time](0012-one-update-at-a-time.md).

A project at level 4 can let the factory merge its own pull requests. Several jobs can run at once, any of them can stop at any moment, and GitHub can merge without its answer arriving. Two changes that are merged together also make it hard to say which one broke the default branch. So there is one merge at a time, and it starts with a plan in the factory's records. [How it works](../ticket-lifecycle.md#merges-by-the-factory) is described elsewhere.

**The owner allows it in a setting of its own.** `pullRequests.mergeInto` names the branch. Level 4 existed before the factory could merge, and then it only showed the order. If the level alone were enough, such a project would start to merge because somebody upgraded it. The name of the branch also keeps the permission from moving along when the default branch changes.

**The plan is saved first, and nothing else is merged until its result is known.** The records change only from the version that somebody read, so of two jobs only one gets its plan saved. The job then reads everything again, because the plan itself takes a moment. It names the commit in its request, so GitHub refuses a newer one. GitHub offers no such promise for two other things. Somebody can merge into the default branch in the last second, and then the factory checks the result of both. And somebody with write access can point the pull request at another branch. The factory looks at that among the last things before it asks, so less than a few seconds are left. Afterwards it finds that the merge is not on the default branch, and a person gets the ticket.

**A lost answer is never answered with a second request.** What GitHub shows decides. A job asks for a merge at most five minutes after its plan, and after 15 minutes the factory takes GitHub's word that nothing was merged. Then it decides anew, with everything that changed since. Where GitHub contradicts itself, a person decides, because a wrong guess would either merge twice or close a ticket for work that is not there.

**Only merge commits.** A merge commit names both commits it was made from, so the default branch itself shows what was merged. With a squash or a rebase, only the page of the pull request does. A project that forbids merge commits goes on merging by hand, and the comment says so. Other methods can come later if projects need them.

**No way around a rule.** GitHub lets an App on a bypass list merge past a rule without saying so. The factory therefore asks for each rule whether that is the case, and merges nothing unless GitHub says no. That covers rulesets. GitHub does not show an App who may bypass the older kind of branch protection, so an owner who uses both has to look there. Newer versions of GitHub's API can merge in the background and turn such exceptions off in the request. We left that out, because a merge in the background can still happen after its job has ended.

**One that cannot be merged lets the others go ahead.** Another rule or a changed workflow file can need a person, and nobody else should wait for that. The factory tries again when something happens on the pull request or its ticket, when one of the two commits changes, or after an hour. One that only has to be brought up to date is not even asked for. [Updates and conflicts](0012-one-update-at-a-time.md) are decided elsewhere.

**A closed ticket does not end the wait.** The author of a ticket can close it, and so can words in a commit. If that counted, anybody could let the next merge follow a broken one. So only somebody with write access ends the wait, by closing it by hand, and only where no check gives a result.

The cost is time. Each merge waits for the checks of the one before, and a project without `checks.workflows` learns about their end only once an hour. The records of a project that used this cannot be read by an earlier version of the factory.
