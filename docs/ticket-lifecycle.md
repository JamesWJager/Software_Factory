# From request to verified change

This document describes the agreed design. The runtime decides how events move a ticket between states. The orchestrator in `packages/claims` saves and carries out those decisions. The workflow uses it [from a ticket to its closure](#from-a-ticket-to-a-pull-request).

## Planning and eligibility

The [planned prompt intake](specs/v0.3.0.md) describes this path. It starts with an idea in a GitHub issue that has the label `factory-idea`. The label alone authorizes nothing. Planning begins once the factory has checked that a person with write access added it. A planning agent uses `/grill-with-docs` for open questions, `/to-spec` for agreed requirements, and `/to-tickets` for independently deliverable work and dependencies. A complete request can proceed unattended within the project's autonomy level. If a decision is missing, the agent asks in the ticket tracker and ends the run. An answer triggers reassessment.

The orchestrator maps these states to the project's ticket tracker. Only eligible tickets can enter implementation. An explicitly trusted source may bypass manual triage under project policy. Dependency, capacity, risk, and approval rules still apply.

| State | Meaning |
| --- | --- |
| `needs-triage` | Assess scope and eligibility. |
| `needs-info` | Await clarification. |
| `ready-for-agent` | Eligible for scheduling. |
| `blocked` | Await a prerequisite. |
| `in-progress` | A lead owns implementation or active rework. |
| `in-review` | Check the proposed change and review it. |
| `needs-rework` | Return findings to the lead. |
| `needs-approval` | Await required human approval. |
| `ready-to-merge` | All applicable gates passed for the current revision. |
| `verifying` | Verify the merged change on the development branch. |
| `completed` | Development verification passed. |
| `ready-for-human` | A human must take over or resolve an escalation. |

### What the colors mean

Setup gives each state's label a color, so a list of tickets shows who has to act.

| Color | Who has to act | States |
| --- | --- | --- |
| Yellow to red | A person, and the stronger the color the more urgent | `needs-triage` (pale yellow, for a new ticket that has no go-ahead yet), `needs-info` (yellow), `needs-approval` (orange), `ready-for-human` (red) |
| Blue | Agents that write code | `ready-for-agent` (light blue), `in-progress` (blue), `needs-rework` (dark blue) |
| Purple | The factory, which checks the work | `in-review` (purple), `verifying` (light purple) |
| Green | It passed. A person merges `ready-to-merge`, or [the factory does](#merges-by-the-factory). `completed` needs nobody | `ready-to-merge` (green), `completed` (pale green) |
| Dark gray | Nobody, until another ticket is done | `blocked` |

One label is not for tickets and has a color that no state has: the pink `skip-factory-review`, with which an admin [lets a pull request through](#pull-requests-by-people).

The colors are for people only, and the factory never reads them. You can change any of them on GitHub, and [setup keeps your choice](installation.md#provision-github).

### Tickets on GitHub

The GitHub adapter follows these rules.

Each state is an issue label. A ticket needs exactly one. The factory adds the new label before it removes the old one, so an interrupted change leaves two rather than none, and repeating it finishes the job. It leaves the labels alone while an approval waits to be read, which takes about a minute.

Someone with write, maintain or admin access authorizes work by adding `ready-for-agent`. The factory checks who added it, because an issue form or a person with less access can set the same label. A label added by an App does not count, even with a person's token, unless the project [names that App](configuration.md#let-an-app-approve-work-for-you) and the person has that access. One on a closed ticket never counts.

Prerequisites come from GitHub's issue dependencies and from a `Blocked by` line or section in the text. Each must be closed as completed. One closed as not planned, or one the factory cannot read, still holds the ticket back. The factory reads only its own repository, so link a prerequisite in another one as a dependency. Named only in the text, it holds the ticket until someone removes it.

Reads are retried after an outage. Writes are not, because a request whose answer was lost may have gone through. When a rate limit applies, the factory stops and reports when it ends.

### How an event moves a ticket

The runtime takes the ticket's record, one event and the project configuration. It returns the new record and an execution plan, and performs nothing itself. The same input always gives the same answer.

| Answer | When |
| --- | --- |
| applied | The event fits the state. The plan lists what to do next. |
| duplicate | This delivery was already applied. |
| stale | It concerns a run that no longer owns the ticket, or a revision the ticket has moved past. |
| refresh | A push was missed. Read the branch again before relying on any decision. |
| rejected | The state does not allow it, the autonomy level does not permit it, or it names another pull request. |

A review or approval counts only for the commit it was given for. A new commit on a change under review returns the ticket to `in-review`. A merge is always followed by verification, even when a human merged early or merged a commit the factory had not seen. In both cases the owner is told. A blocking finding that arrives after approval still returns the change to rework.

A run that fails or stops returns the ticket to `ready-for-agent`, or to `needs-rework` when a pull request exists. When attempts run out, or development verification fails, the ticket moves to `ready-for-human`. When a human hands back a ticket whose merged change failed, the fix gets a new pull request.

### Claims and recovery

The factory keeps [its own records](adr/0009-state-on-a-git-reference.md) of tickets and budgets on a Git reference. Labels show the state to people. The records decide.

A run must claim a ticket before it implements anything. The claim checks that the authorization still stands, that the words are the ones that were authorized, that no prerequisite is open, and that the budget allows the run. If the words changed or the authorization is gone, a human has to look. An authorization covers the words the ticket had when the factory first saw it, so a later edit needs the label added again. The claim and the budget entry are saved together, and only one of several simultaneous claims succeeds.

Every decision is saved before its effects, together with the steps still to do. The recovery pass finishes steps that were interrupted. It also:

- ends runs that can no longer be alive: once the time limits of their jobs have passed, plus an hour of waiting. A stopped run uses up no attempt, but is charged everything it was given
- adopts a pull request whose run stopped before reporting it
- notices pushes, merges, approvals, objections, changed results of the project's checks, changed settings, closed tickets and pull requests, completed prerequisites, answers and new tickets that no event reported
- restores the state label, and starts work again when nothing came of it within an hour, or when [a switch](delivery.md#how-a-switch-behaves) for it was changed since

A run that lost its claim cannot change the state any more, but the pull request it opened is kept for the next run. A failed attempt, and an implementation that review rejects, each count once however often they are reported.

Only the reporter and people with write access can answer a question. To hand a ticket back after a human took over, add `ready-for-agent` again yourself, because an App cannot do this for you. That also starts the count of attempts again, but not what was spent. If the ticket has a pull request, it goes back to review, which decides whether the change needs rework.

### From a ticket to a pull request

The workflow in a project has three jobs. It works for one ticket at a time.

| Job | What it does | Credential |
| --- | --- | --- |
| `decide` | Checks [the switches](delivery.md#emergency-controls), records what happened, triages by rules, claims a ticket and writes the request for a run | Both Apps |
| `agent` | Runs one agent on a copy of the commit in the request. Each review gets a job of its own | Provider |
| `publish` | Checks the switch for the whole factory again, and that for new tickets if it has to open one, [checks the result](security.md#check-what-a-run-left), publishes it and ends the run | Both Apps |

It starts when an issue, a comment or a factory pull request changes, when a pull request gets or loses the label [`skip-factory-review`](#pull-requests-by-people), when a [workflow that the project names](configuration.md#name-the-projects-checks) ends, every hour, and when you start it by hand. An event only tells where to look, because the state always comes from GitHub and the factory's records. The exception is the text of a ticket at the moment somebody adds `ready-for-agent`: the approval covers exactly those words.

The factory starts its own work by sending the workflow a message with a ticket number. A repeated or forged message has no effect, since the records decide what the ticket needs. A ticket enters the factory with its first state label, such as `needs-triage`.

- The jobs exchange the request as a file. Its digest travels separately, so a job with an agent in it cannot replace it.
- A run gets the time its job has, less 15 minutes for the steps around it.
- When a run comes to nothing, a comment on the ticket says why. When a limit stands in the way, a comment names it, what the runs reported, what is only set aside, and what to do. If publishing itself fails, the log of the job says so. Run that job again, or leave it to the recovery pass.
- One comment on the ticket and one on its pull request say what the work has cost so far. They change when a run ends. [Turn that off](configuration.md#show-what-tickets-cost) if you do not want it. When GitHub does not take the cost, the work goes on. The recovery pass tries again, and its log names a cost that it still cannot show.
- After three runs in a row that ended without any result, for example because the provider refused the credential, a human has to look.
- `publish` can be run again. It finds what an earlier attempt did, so a ticket keeps one pull request. To repeat the agent's work, use "Re-run all jobs", which claims the ticket anew and is charged like any run.
- The factory does not start when somebody else has commits on the ticket's branch.
- GitHub switches off the hourly start in public repositories after 60 days without activity. Turn the workflow on again in the Actions tab.
- **In a public repository, the factory hears about pull requests later.** GitHub [blocks](https://github.blog/changelog/2026-11-02-pull_request_target-blocked-by-default-december-2) the event `pull_request_target` there, which tells the factory about a push, a merge, a closed pull request or the label. The factory finds out at its next start: when a named workflow ends, when somebody comments, or within the hour. GitHub lists each blocked event as a failed run of the workflow, which you can ignore. [Why the factory leaves the block in place](adr/0016-clearances.md#where-github-blocks-the-event).

### Reviews by agents

From autonomy level 3, the factory reviews each commit of its pull requests. The files and lines that really changed decide who reviews, not what the ticket expected:

| Who | When |
| --- | --- |
| General reviewer, and the agents listed under `required` in the team | Always |
| A specialist for each kind of file | From medium size. In smaller changes, only for files that the author does not specialize in. While a change is small, the general review is enough for plain code such as TypeScript or Python |
| Security | Security controls, migrations and delivery logic, or a list of files that GitHub cut short |
| Architect | Large changes, code whose lines GitHub did not count, or three or more kinds of files |
| QA | Code changed or added without any test, from medium size |

Each agent reviews once, whatever it was chosen for. When nobody but the author has the expertise, a human has to approve. The check lists who reviewed and why. The kind of a file comes from its name. A project can add specialists with capabilities such as `python`, `go`, `rust`, `ruby`, `php`, `jvm`, `dotnet`, `swift`, `cpp`, `shell` or `frontend`.

- An agent that worked on the change never reviews it. Reviews are published by the review App, which writes no code.
- Each reviewer runs on its own machine with a copy of the exact commit and the commit it started from. Whatever it changes there is thrown away.
- A finding names its severity, the place, what goes wrong, the evidence and what should happen instead. An answer that lacks any of these does not count.
- Critical and major findings return the change. Minor findings and suggestions do not.
- A review counts only for its commit and for the words of the ticket that were approved when it started. After a push or a new approval, new reviews start and the old ones decide nothing.
- A review that comes to nothing is repeated. After three in a row by the same reviewer, a human has to look.

Each review appears as a comment on the pull request as soon as it ends. It starts with the name of the agent and lists the worst findings first. A closed pull request gets no reviews. The check `Factory / review` on the commit carries the decision. The comments neither approve nor block, because GitHub cannot tell the agents behind one App apart.

### Corrections after a review

Critical and major findings go back to the lead agent that wrote the change. It works on the same branch and pull request, and gets the ticket, the descriptions of the change and its corrections, all findings with their numbers and its earlier answers. If it left the team, the rules choose another lead.

- The lead corrects each blocking finding or disputes it with a reason. It cannot pass over one and leave the change as it is.
- What it says appears on the pull request under its name, and the reviewers get it with their next task. If nothing changed, only those who found something blocking look again. If one of them left the team, a human has to approve.
- A corrected commit needs all its reviews again. So does a commit whose ticket got new approved words, before anybody corrects it.
- Each change that a review returns uses up one of the ticket's `maxAttempts`. `maxDisagreementRounds` can end a dispute earlier. A round counts when a reviewer still finds something blocking in the file whose finding was disputed.
- Handing the ticket back starts both counts again.

#### When the author and a reviewer cannot agree

Some disputes do not end: the author stands by the change, and the reviewer by the finding. Then a person decides. A project can [let an agent decide first](configuration.md#let-an-agent-settle-disputes). This is off unless the owner turns it on.

1. **When:** the dispute would go to a person now, because `maxDisagreementRounds` is reached or no attempt is left. Nobody is asked if a decision could not help, for example because something else has to be corrected too and no attempt is left for that.
2. **Who:** an agent of the team that may review, and that neither worked on this ticket nor reviewed it. Whoever knows about the files in question comes first, then the architect, then anybody else. If everyone is involved, a person decides.
3. **What it goes by:** the approved words of the ticket, the project's documented standards, and the code as it is now. It gets the finding with its evidence and the author's reasons, works on a copy, and can run the project's checks.
4. **What it answers:** one decision for each finding, with a reason.

| Decision | What happens |
| --- | --- |
| Has to be fixed | The change goes back to its author, who cannot dispute this again on this commit. If no attempt is left, a person gets the ticket |
| Does not have to be fixed | The finding holds nothing back any more, for this commit |
| A person has to decide | The ticket goes to a person, also if the other findings were decided |

The review App puts the decision and its reasons on the pull request. The check `Factory / review` names who decided, and [the audit record](security.md#audit-records) keeps it.

- **It decides only about these findings.** Failed checks, [protected changes](security.md#profiles), somebody who asks for changes and every other finding count as before. If a check fails while it decides, the decision is recorded, and the change still goes back or to a person. If one fails before that, the author corrects it first, and nobody is asked yet.
- **Critical findings and those of the security review go to a person.** No agent can set one aside. If one of them is part of the dispute, a person gets all of it. The same happens with more than 10 findings, and with one by an agent that left the team.
- **Only what was disputed:** the finding has to be one that the author answered and the reviewer then repeated. The same words show that, and so does the same line while the commit is the same and the reviewer names only one problem to fix there. Any other finding, also in the same file, goes to the author first.
- **It covers one commit and one version of the ticket's words.** A new commit gets all its reviews again. The reviewers learn what was decided and why, but what they find counts.
- **It decides once.** If the author and a reviewer disagree again later, a person decides. After a person handed the ticket back, an agent can be asked once more, but not on a commit about which one has decided.
- **When nothing comes of it:** it is tried again. After three times in a row, a human has to look.
- **A conflict with the default branch** is no finding, so nobody disputes it or decides about it.

[A decision record](adr/0018-uninvolved-agent-settles-disputes.md) has the reasons.

### Before a merge

The check `Factory / merge-eligibility` says on each commit whether it may be merged. Who merges depends on the project:

| Autonomy level | Who merges |
| --- | --- |
| 1 to 3 | People |
| 4 | People. The factory shows [the order](#the-order-of-merges) |
| 4, and `pullRequests.mergeInto` names the default branch | [The factory](#merges-by-the-factory), for its own pull requests. People can still merge too |

[Keeping a pull request up to date](adr/0012-one-update-at-a-time.md) only changes its own branch, at every level.

| Result | What it means |
| --- | --- |
| Success | The project's checks passed, every required review is in, nothing blocking is open, and a human approved it where that is needed |
| Action required | Only a human's approval is missing |
| Failure | Something has to be corrected, or the commit was ready and no longer is |

- **Checks of the project:** all that ran have to pass, also the ones that no rule requires. They come before the reviews. A failure goes back to the lead agent and uses up an attempt. The agent that corrects it also gets what GitHub's annotations of each failed check say, with the file and line where they name one: errors first, up to 4,000 characters per check, and marked as untrusted. If a check has none or they cannot be read, the agent gets only what the check itself reports. Nobody can dispute it. A cancelled check is not a failure: a human has to look when it, or a required check, still has no result after two hours.
- **Approval by a human:** needed for [protected changes](security.md#profiles), for expertise that nobody else on the team has, when no checks ran or a required one was skipped, and when somebody asked for changes. The check `Factory / review` lists the reasons.
- **How to approve:** approve the pull request in a review on GitHub, as a person with write access. That covers exactly the commit you looked at. After an update from the default branch, GitHub can go on showing an earlier approval, but the factory asks for a new one. The factory notices within an hour, or at once when somebody comments on the pull request.
- **Taking it back:** if a check runs again and fails, somebody withdraws the approval or asks for changes, or the approved words of the ticket or the project's settings change, the result changes to failure and the ticket goes back. The factory notices this in the same way, so look at the project's own checks too before you merge.

### The order of merges

At [autonomy level 4](configuration.md#see-the-order-of-merges), the factory shows which pull request gets merged next. The last line says whether the factory does that itself. Once a pull request has passed its checks and reviews for the first time, one comment on it says when its turn is and what it waits for, such as:

> **This pull request is number 2 in line to merge.**
>
> The order now: pull request 12, then pull request 15. Whichever was ready first goes first, one at a time.
>
> It also waits for this:
>
> - **Branch rule:** no active rule for `main` requires the check `Factory / merge-eligibility` from the review App. Turn on the ruleset "Software Factory" in the settings of the repository, or run setup again if it is missing.
>
> *The factory merges it by itself when its turn comes and nothing holds it back.*

- **The order:** a repair of the default branch goes before everything else. Of the others, whichever was ready to merge first goes first. If two became ready at the same moment, the lower number of the pull request does. A pull request keeps that moment when its checks run again, or when it gets a new commit. Until it is ready again, it lets the others go ahead.
- **What it can wait for:** a person's approval, the project's checks, another look by the factory, a correction, a conflict that an agent settles, an [update](#keeping-pull-requests-up-to-date), a person who has to take over its ticket, a [pause](security.md#pauses), another merge that is not verified yet, a [switch](delivery.md#stop-one-kind-of-work) that is off, and a branch rule that is missing or does not fit. If the factory merges itself, it also waits for the checks of the latest commit on the default branch, whoever put it there. The comment names all that apply. While merges are paused, only the repair keeps its turn.
- **After a merge:** the others wait until the checks on the default branch have ended. If nothing shows whether the result works, they wait until somebody has looked at it and closed its ticket.
- **When it is behind the default branch:** the comment says so on the one that is next, and where pull requests have to be up to date, on the first ten in line. With [`requireUpToDate`](configuration.md#choose-whether-pull-requests-must-be-up-to-date), the factory updates the one that is next here first, and one that is up to date already can go ahead of it. Without the setting, being behind holds nothing back.
- **When it conflicts with the default branch:** where the factory merges by itself, it finds out when the turn comes, and [an agent settles it](#when-a-pull-request-is-behind-or-conflicts). Where people merge and pull requests need not be up to date, this comment does not mention it. [A comment of its own](#when-a-finished-pull-request-conflicts) does.
- **When it changes:** the comment is brought up to date each time the factory starts, which is at least once an hour. GitHub tells nobody about such a change. If GitHub does not let the factory read the switch, it counts as off and the comment says so.
- **At a lower level:** no comment appears. The check `Factory / merge-eligibility` says that the level leaves the merge to people.

The order, and the merge that is under way, are in `line.json`, beside the factory's [other records](adr/0009-state-on-a-git-reference.md).

### Merges by the factory

This happens only where the owner [allows it](configuration.md#let-the-factory-merge-by-itself). The factory then merges the pull request that is next, waits until the checks passed on the merged commit, and goes on with the one after it. When something breaks, it is clear which change did it.

1. **It picks the next one.** Only pull requests count that the factory opened for a ticket that is still open, and whose words are still the approved ones, and whose checks and reviews have passed. A protected change needs a person's approval of exactly that commit.
2. **It writes down the plan.** From then on, no other job can merge.
3. **It looks at everything again:** the pull request, its checks, reviews, approvals and objections, the project's settings, the branch rule, the default branch, then the branch that the pull request goes into, and the switches last. If anything changed, nothing is merged and the factory decides anew.
4. **It asks GitHub** to merge exactly this commit, with a merge commit. GitHub enforces the branch rule as for anybody else.
5. **It checks the result** [like any other merge](#after-a-merge). Until that has ended, nothing else is merged. The ticket closes only then.

- **A merge by a person counts too:** the factory waits for its checks. The same is true for any other commit on the default branch. If checks fail on a commit that did not come from a ticket, the factory merges only repairs until they pass there or on a later commit. A commit on which no checks run holds nothing back.
- **The ticket stays open until the result is checked:** if its author or a commit closes it before that, the factory opens it again. Somebody with write access can close it by hand. That says that the work is fine although no check gives a result. The others still wait while a check can give one, for [as long as for any merge](#after-a-merge), and while one has failed.
- **When the ticket was edited:** the work was approved for other words, so the factory does not merge it. Put the old words back, or add `ready-for-agent` again. Then the change gets new reviews against the new words.
- **When one cannot be merged:** the comment on the pull request says why, such as a rule, or something that GitHub does not show the factory. The others go ahead. The factory tries again when something happens on the pull request or its ticket, when the default branch changes, or after about an hour, once no other is left.
- **When GitHub's answer gets lost:** nothing else is merged until it is clear what happened. The factory looks at the pull request and the default branch. If the merge went through, it checks the result. If 15 minutes later GitHub still shows that nothing was merged, it decides anew, and never repeats the old request. The same happens when a job was stopped halfway.
- **When nobody can tell:** the ticket goes to a person, and the others wait. Look at the pull request and the default branch. Then close the ticket if its work is there, or add `ready-for-agent` yourself if it is not.
- **When a merge breaks the default branch:** merges [pause](security.md#pauses). The [repair](#after-a-merge) can still be merged, and goes first, until the broken work is fine some other way. The others go on only after a person ended the pause.

The records of a ticket say [why its change qualified and what became of the merge](security.md#audit-records). [A decision record](adr/0017-one-merge-at-a-time.md) has the reasons.

#### When a pull request is behind or conflicts

Neither keeps the others waiting for good. The factory never overwrites a branch: it only adds commits.

| | `requireUpToDate: false`, the default | `requireUpToDate: true` |
| --- | --- | --- |
| **It is behind** | The factory merges it as it is. The comment says that it was behind, and so does the record of the merge. If GitHub did not answer that question, only the log of the job says so. Problems between the two can show only afterwards, when the factory checks the result on the default branch | The factory [brings one at a time up to date](#keeping-pull-requests-up-to-date), in the order of merges. The checks, reviews and any approval start again, and only then is it merged |
| **It conflicts** | When its turn comes and GitHub shows that both sides changed the same lines, it goes back to the agent that wrote it | The same, when the factory brings it up to date |

- **While the agent works:** the others go on. The resolution then goes through the checks and reviews like any correction, and a protected change needs a new approval. The pull request keeps its place, so it is next again once it is ready.
- **What it costs:** one run of the agent and new reviews each time. The limits of the ticket and the project count as always, such as `maxAttempts` and `maxCostPerTicket`. [`IMPLEMENTATION_ENABLED`](delivery.md#stop-one-kind-of-work) stops these runs too.
- **How often:** at most `maxUpdates` times for one ticket, counted together with updates. After that, a comment on the pull request asks a person to resolve the conflict, and the others go on.
- **When an agent cannot do it:** if the pull request changes a workflow file, or the attempts are used up, the ticket goes to a person.

[A decision record](adr/0012-one-update-at-a-time.md) has the reasons.

### Pull requests by people

The factory reviews only what its agents wrote. When the merge rule is on, it therefore holds back a pull request that you opened yourself. As an admin of the repository, you can let it through and leave the rule on:

1. Look at the latest changes of the pull request.
2. Open **Labels** on its page, and choose `skip-factory-review`.
3. Only in a public repository: write any comment on the pull request. GitHub [does not tell the factory about labels](#from-a-ticket-to-a-pull-request) there, so it would look only once an hour.
4. Wait a minute or two, until `Factory / merge-eligibility` has passed. Then merge.

This is a clearance. The check says who gave it, and that the factory did not review the commit.

- **Your own checks count:** the factory waits until the project's checks have passed. It looks again when a [workflow that the project names](configuration.md#name-the-projects-checks) ends, when somebody comments on the pull request, and every hour. If no checks ran, or a [required one](configuration.md#name-the-projects-checks) was skipped, the label still works and the result says so.
- **A new commit needs the label again:** the factory takes the label off, and a comment tells you. The same happens when the branch is updated from the default branch.
- **Taking it back:** take the label off, or close the pull request. In a public repository this takes effect within an hour, or when somebody comments on the pull request.
- **Forks:** in a public repository the label does not work for a pull request from a fork, because nothing shows safely which commit got it. The factory takes the label off and says so. Push the branch to this repository and open the pull request from there, or turn the rule off while you merge.
- **When the label does not count:** the factory takes it off and says why in a comment. That happens when somebody other than an admin added it, when an App did, or when the factory itself opened the pull request.

- **When nothing happens:** the factory has to be running. While it is switched off or its workflow is disabled, the label does nothing.

For an update of the factory itself, [the guide does all of this](installation.md#when-your-default-branch-takes-only-pull-requests) after one yes.

[Who counts](security.md#clearances), and [why it works this way](adr/0016-clearances.md).

### When a finished pull request conflicts

This is about projects where people merge, which is every project without `pullRequests.mergeInto` at autonomy level 4, and where [`requireUpToDate`](configuration.md#choose-whether-pull-requests-must-be-up-to-date) is off. A finished pull request can then come into conflict with the default branch, and GitHub blocks its merge. It counts as finished when it is `ready-to-merge` or `needs-approval`.

The factory then writes one comment on the pull request. It says that both sides changed the same lines, and asks a person to merge the default branch into the branch of the pull request and resolve the conflicts. The checks and reviews then start again. No agent starts, so this costs no model use.

- **Once for each commit:** later events add nothing. A new commit that conflicts again gets its own comment, once it is finished.
- **When GitHub does not know yet:** GitHub works out in the background whether there is a conflict. Until it says so, the factory says nothing, and asks again the next time it starts, which is at least once an hour.
- **While merges are paused:** the comment appears all the same, because people can still merge.

### Keeping pull requests up to date

This happens only in projects that [ask for it](configuration.md#choose-whether-pull-requests-must-be-up-to-date) with `pullRequests.requireUpToDate`. When the default branch moves on, the factory merges its latest commit into a finished pull request. The checks, the reviews and, where needed, a human's approval then start again, because nothing that was decided before covers the new commit. An update does not count as an attempt of the author.

- **One at a time:** only one pull request can be merged next, and that merge puts all others behind again. So the factory updates one and lets the others wait until it is merged, goes to a human or is given up. Otherwise every merge would pay for new reviews of every open pull request. Those that can be merged come first, from level 4 on in [the order of merges](#the-order-of-merges), and then those that wait for an approval, so that a human sees the commit they can merge.
- **Where the factory [merges by itself](#merges-by-the-factory):** the others also go on while an agent corrects the updated one, and when GitHub does not take one that is up to date. Nobody knows how long either lasts.
- **Conflicts:** when both sides changed the same lines, the change goes back to the agent that wrote it. It gets a copy in which Git has marked the conflicts. Git cannot mark some of them, for example in a file that one side deleted, so the agent has to change such a file or say that it is right as it is. A result that leaves a conflict open is refused and uses up an attempt. Any other goes through the same validation, checks and reviews as a correction, and the reviewers learn which files both sides had changed. When the attempts or the budget are used up, a human takes over. If the pull request changes a workflow file, a human gets the conflict at once.
- **When GitHub refuses:** the factory's App may not change workflow files. If GitHub refuses an update for that reason, a comment asks a human to press **Update branch**.
- **The limit:** after `maxUpdates` updates of one ticket, a comment asks a human to bring it up to date when they are ready to merge. This keeps a pull request that nobody merges from costing money each time. Handing a ticket back starts the count again.
- **While something is wrong:** nothing is updated while a merge waits for its verification. While merges are paused, only the repair is updated.

The factory notices that the default branch moved when checks end on it, or within an hour.

Without the setting, and where people merge, [a person resolves conflicts](#when-a-finished-pull-request-conflicts). Where the factory merges by itself, [an agent does that](#when-a-pull-request-is-behind-or-conflicts).

Once a ticket is with a human, in `ready-for-human`, a push alone starts nothing. Add `ready-for-agent` yourself when you want the factory to go on.

### After a merge

The factory closes a ticket only when the project's checks passed on the merged commit. No agent takes part, and every check that ran counts, as before a merge.

- If no checks run on the development branch, those of the pull request count, but only when the merge left exactly the same files.
- When checks fail, the ticket stays open and goes to a human. The factory opens one ticket for the repair, which starts with `needs-triage` and needs an approval like any other. Later merges that fail one of the same checks are added to that ticket.
- The original ticket closes by itself when the checks pass after a second run, or on a later commit. That commit has to contain the merge and what it changed, and every check that failed has to have passed there.
- When nothing shows whether the merge works, because no checks ran, a required one was skipped, there is no result after a day, or the merge is no longer on the development branch, a human decides. The factory does not close the ticket.
- What the checks said stays in the factory's records, also after a repair.

A ticket that a person closed stays the way they closed it. Where the factory merges by itself, [that takes write access](#merges-by-the-factory) until the merge is checked.

### Pull requests and checks

Trusted code publishes a change that was validated elsewhere. Each ticket has one branch, `factory/ticket-7`, and one pull request into the development branch. After a merge whose verification failed, the fix gets `factory/ticket-7-2` and a new pull request.

- The published tree must be exactly the one that was validated.
- The branch moves only from the commit the run started from. If somebody pushed meanwhile, publishing stops.
- The commit names its agent and its run. A repeated attempt finds it and adds only what is missing, such as the pull request.
- The pull request opens with the agent that wrote the change and the ticket it is for, because all agents of a role share one App. The agent then says what changed, why, how it was tested and what deserves a closer look. The last line reminds readers that the description is the agent's own account, which the checks do not rely on.
- It refers to its ticket without closing it, because a ticket closes after verification. References, mentions and factory trailers in an agent's words are broken, so that they have no effect.

A review starts with what came out of it in words, such as "The Security Engineer agent found nothing to fix". What the reviewer checked follows, then the findings with those to fix before merging first. The last line names the commit, which GitHub shows as a short link. The author's answer to a review has the same form. These texts are only for people: the factory reads its decisions from its records.

Decisions appear as checks named `Factory / …` on one exact commit. A new commit has none. The same evidence is published once and cannot change its conclusion, and a late retry never replaces a newer decision. Other Apps can create checks with the same name, so a branch rule must require them from the review App.

## Scope and scheduling

Estimate complexity from likely files, lines changed, token use, architectural reach, technologies involved, and testing effort. Assess risk separately, including security and data integrity. A one-line permission change can be trivial to implement and still require a human.

Use the thresholds in the project's [`complexity` settings](configuration.md#size-the-work). Trivial work starts with one implementer and one independent reviewer. Small work follows the standard process. Medium work adds specialist coverage. Decompose large work before scheduling. Critical risk requires human involvement regardless of size.

The runtime routes a ticket by rules and accepts a model's assessment only as a refinement. A valid assessment supplies the size estimate, the expertise needed and a preferred lead. It can raise the risk but not lower it, and the lead must be able to do the work. Malformed output is ignored, except for a warning about risk. Without a usable assessment the ticket counts as medium, and the specialist comes from the files and technologies it names. If none matches, the general engineer takes it, or a human when the team has none.

Risk comes from the names of the files likely to change and the project's [protected categories](security.md#profiles). Security controls, migrations and delivery logic are critical. The security profile decides which changes need approval, not how risky they are. A ticket without acceptance criteria goes back to its author with a question.

Schedule independent tickets concurrently within configured concurrency, time, and token budgets. Avoid likely file conflicts where practical and serialize merges.

Fix a directly related blocker within scope when appropriate. For a missing prerequisite, create a dependency and block the original ticket. Record unrelated bugs, architectural investigations, and enhancements separately. Deduplicate proposed tickets and enforce configurable creation limits.

## Review and approval

Run deterministic CI first. After it passes, run independent reviews in parallel. Always require a general review. Reassess coverage from the actual diff and risk, including frontend, backend, database, security, architecture, and QA expertise where relevant.

Critical and major findings block merging. Project policy determines whether minor findings block. Suggestions, informational comments, and subjective preferences alone never block. Each blocking finding must locate the affected code, explain the failure, provide evidence, and describe expected behavior.

An independent adjudicator can [settle conflicting findings](#when-the-author-and-a-reviewer-cannot-agree) using the specification, documented standards, and evidence, where the owner allows it. Escalate unresolved disagreements to a human. Adjudication cannot waive failed deterministic checks, mandatory security controls, or required human approval.

Keep discussion and reviews on the pull request. The trusted orchestrator enforces [commit-specific review decisions](adr/0004-review-enforcement.md) through checks covering CI, implementation, review, security, approval, and merge eligibility. New commits invalidate affected decisions and require reevaluation. Missing required evidence prevents merging.

Ship conservative approval defaults. Owners may configure protected changes for their project. Changes to approval policy itself always require human approval.

## Rework and completion

Send failed checks or blocking findings to the original lead in a fresh run on the same branch and pull request. Include the ticket, specification, implementation summary, current revision, open findings, CI failures, and prior rework. Repeat CI and review after corrections.

Escalate after three unsuccessful attempts by default. Account for infrastructure failures and provider outages separately from implementation failures.

Keep the ticket open after merge. Close it only after development verification succeeds. On failure, [pause further merges](security.md#pauses), return the ticket to investigation, revert when safe, record an incident, and assess how to prevent recurrence.
