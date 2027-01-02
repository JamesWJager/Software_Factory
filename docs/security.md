# Security and operating limits

This design describes planned controls. The runtime currently resolves role permissions, identifies protected changes and decides whether budgets allow a run; on GitHub, the factory so far enforces them from a ticket to a pull request that is ready to merge and to the verified merge, for its own work only. A human judges and merges every change, unless the owner of a project at level 4 [lets the factory merge](configuration.md#let-the-factory-merge-by-itself). Owners choose a security profile independently of how much work they automate.

## Profiles

| Profile | Intended use |
| --- | --- |
| Sandbox | Disposable experiments |
| Personal | Individual projects |
| Team (default) | Collaborative repositories |
| Enterprise | Organizations with stricter governance |

Profiles supply customizable approval, isolation, credential, budget, and audit retention settings. All profiles preserve the execution boundaries below.

Profiles currently differ only in which changes need human approval:

| Profile | Changes that need human approval |
| --- | --- |
| Sandbox, Personal | Factory definitions, workflows, security controls, delivery logic, and database migrations |
| Team | The above, plus dependency manifests and lockfiles |
| Enterprise | Every change |

The runtime classifies changes by path. A path it cannot interpret needs approval. Names alone cannot reveal every protected change, so a clean result never proves a change is harmless. Every migration needs approval because a file name cannot show whether it is destructive.

## Authorize the work

Verify who authorized a ticket before spending project resources. A public submission alone grants no execution authority. Read governing instructions from a trusted revision. Treat tickets, comments, source files, dependencies, build output, and logs as untrusted input. A pull request cannot replace the instructions used to review itself.

### Approvals through an App

A label that an App adds for a person looks like that person's own, but nobody may have looked at the ticket. So it approves nothing by default. A project can [name Apps](configuration.md#let-an-app-approve-work-for-you) whose labels count. This gives away a check on purpose, and the reasons are in [a decision record](adr/0011-approvals-through-named-apps.md):

- Every tool that can act for you through a named App can start work and spend your budget. Set `maxCostPerTicket` and a [weekly or monthly limit](configuration.md#limit-spending) first.
- A tool that reads tickets can be talked into approving one by the words of the ticket. In a public repository, anyone can write those words.
- It covers the words of a ticket, at the start and when they change while work is under way. An App cannot hand back a ticket that waits for a human, or end a pause.
- The setting has no effect on the approval of a protected change, in either direction. GitHub does not say whether a review was sent through an App. A tool that may write to pull requests for you could therefore approve one in your name, with or without this setting. Do not let it.
- The person behind the App needs write access at that moment, and again when a run claims the ticket. The factory recognizes the App by the ID that GitHub reports, never by a name or a text.
- The factory's own two Apps are refused, so no agent of the factory can approve work through them. Give agents a provider credential that cannot act on GitHub.
- The factory sees only what GitHub reports. GitHub names Apps, but not a personal access token or a tool such as `gh`. A label that somebody adds with one of those counts as theirs, with or without this setting.
- The setting comes from the default branch. It is part of the factory's definition, so a change that an agent proposes to it needs a human's approval.
- The audit record names the person and the App for every run, and the pull request names the latest approval at the moment it was opened.
- Going back is limited. A factory from before this setting refuses a configuration that has it, and cannot read the records of any ticket that an App approved, finished ones included.

### Clearances

The merge rule also holds back pull requests by people. An admin can [let one through](ticket-lifecycle.md#pull-requests-by-people) with the label `skip-factory-review`, and the rule stays on. Anyone who may sort issues can add a label, so the label alone proves nothing. [A decision record](adr/0016-clearances.md) has the reasons.

- Only an admin of the repository counts, who could turn the rule off anyway. Write access is not enough. If the rule comes from the organization, nobody in the repository can clear anything.
- No App and no bot counts, whoever it acts for. `authorization.viaApps` has no effect here. GitHub does not say so when a tool uses a person's token, the `gh` command or an OAuth app, so do not give an agent such access as an admin.
- It covers the commit that the pull request had when the label was added. GitHub's own log of the branch shows which one that was. If somebody pushed while you were looking at an older page, that is the new commit. Look at the latest changes before you merge.
- It never works on the factory's own pull requests, or on another one with a commit that an agent made.
- The project's own checks still count, and none may fail. If none ran, or a required one was skipped, the label lets the commit through all the same, and the check says so. Their workflows run as the pull request defines them, so look at changes to them yourself.
- After a push or when the label comes off, it takes the factory a minute or two to take a clearance back. An earlier commit that was cleared can pass until then. In a [public repository](ticket-lifecycle.md#from-a-ticket-to-a-pull-request), or if a bot takes the label off, it can take an hour.
- A pause of merges holds back cleared pull requests too, also one that repairs the default branch. End the pause first to merge it.

### Permissions of a role

Start with no permissions. The orchestrator grants only operations allowed by project policy for the assigned task. Agent instructions cannot increase those grants. The following examples distinguish local work and recommendations from privileged operations.

| Role | Eligible operations |
| --- | --- |
| Implementer | Read source, edit local files, run tests, propose tickets |
| Reviewer | Read source, run tests, propose tickets, recommend approval |
| Planner | Read source, propose tickets |
| Release agent | Read source, run tests, propose tickets and deployments |

The [autonomy level](../README.md#autonomy) decides which roles receive these grants. Planners work from level 1, implementers from level 2, and reviewers from level 3. Level 4 gives no role more: no agent ever merges. It lets the trusted part of the factory [show the order](ticket-lifecycle.md#the-order-of-merges) of merges. That part also merges, [one at a time](ticket-lifecycle.md#merges-by-the-factory), once the owner names the branch in `pullRequests.mergeInto`. Release agents start at level 5, which project configuration cannot select yet. A role below its level, an unknown role, and an unlisted operation are all denied. Run `permissions [path]` from the CLI to see what a configuration grants.

Every agent run, including review and investigation, gets a fresh disposable environment. Keep writable workspaces separate, restrict network access where supported, and transfer only explicitly selected artifacts. Treat all outputs as untrusted. [How a run works](#one-run-of-an-agent) describes what the runtime does so far. Separate trusted jobs validate proposed operations, revisions, and artifacts before performing GitHub writes, approvals, merges, deployments, or rollbacks. They never execute agent-supplied code with privileged credentials.

Agents may propose changes to factory configuration, definitions, skills, workflows, authentication, credential handling, permissions, approval and merge logic, security controls, budget enforcement, deployment, and rollback policies. A human must approve these changes before activation. Files under `.github/workflows/` are the exception for now: the factory's Apps have no permission to write them, so a person makes those changes.

### One run of an agent

A run gets one request that holds everything it may know: the task, the commit, the instructions and its limits. It works on a copy of the project that is deleted afterwards.

- It refuses to start where a GitHub token, an App key or a checkout with credentials is present.
- The agent's processes see only a short list of variables and the provider's own credential. Their copy of the project has no remote.
- It ends when its time is up, whether or not the provider stops by itself.
- It leaves a report and at most one commit on top of the base. The factory reads the changes with Git data that it makes after the agent has stopped, so nothing the agent does to its own copy of that data counts. Files the project ignores are left out, as in any commit. Work that a commit would lose, such as another repository inside the project, is refused with a reason.
- The provider has to stop every process it started.
- An answer of another form, more use than it was given, or completed work without a change is a rejected attempt. An outage, a rate limit, a refused credential or a crash is not an attempt.

#### Check what a run left

The job that ran an agent may be under the agent's control, so [a trusted job checks its files](../packages/validation/src/index.ts) before anything is published. That job has its own checkout and request, and executes nothing that the run left. It refuses:

- a report that has another form, belongs to another run or contradicts itself, and any file nobody asked for
- a change that is not exactly one commit directly on the commit the run was given
- links, submodules, workflow files, names that cannot be shown as they are, and new names that differ from another only in case
- Git data that Git itself would not write, such as two files of one name
- more than 50 MB, or more files or lines than the project's `medium` size. Pictures, fonts and other media count as files without lines.

What remains is the exact content and the name of the resulting tree, so publishing can prove that nothing else reached the repository. It also lists the files a person has to approve. All jobs of one workflow run share a place for their files. A machine that an agent took over completely could therefore replace the results of other agents, such as another review. Nobody measured the use that a report states, so a budget is only as reliable as the job that ran the agent.

#### Claude Code

[The Claude Code provider](../adapters/claude-code/src/index.ts) runs the `claude` command without a terminal. It loads nothing from the project: no settings, hooks, skills, MCP servers or `CLAUDE.md`, because the change under work could have added them. The factory passes trusted guidance itself.

- The credential is an API key or a subscription token. It reaches Claude Code only, not the commands an agent runs.
- Claude Code runs those commands in its own sandbox, which needs `bubblewrap` and `socat` on Linux. They cannot write to lockfiles, package manifests, `.npmrc`, `.env` or `.gitmodules`, so a command cannot install a new dependency. A ticket that needs one is work for a human for now.
- The agent's editing tools can change any file in its own copy of the project, manifests included, and none outside it. What may be published is checked later, from the change itself.
- The factory counts tokens and requests while the model works and ends the run once it goes over a limit. Claude Code itself enforces the cost limit, with its own estimate. A run that is stopped counts as having spent all the money it was given.
- Claude Code repeats a failed request by itself. The factory ends the run when a second try also finds the credential, account or model refused.

The process around an agent is not a sandbox. It relies on the disposable machine of the job around it, and it can reach the network. Nothing it leaves is trusted until another job has checked it.

## Credentials and provider selection

Start with GitHub Actions secrets and environments behind an interchangeable credential interface. Store references in configuration and values outside the repository. Prefer short-lived credentials where supported. Agents never receive App private keys, GitHub write credentials, or production secrets.

The GitHub adapter can get a trusted job a token that covers one purpose on the project's own repository and expires within an hour. It compares what GitHub granted with what it requested and refuses a token that reaches further. The App keys and the provider credential belong in [separate environments](installation.md#provision-github). The runtime refuses to work when the project's workflow is not [the one setup wrote](installation.md#diagnose-and-remove). [The guide](installation.md#set-up-with-the-guide) handles your keys once, on your own computer, to check and save them. [A decision record](adr/0015-guided-setup.md) says why, and what keeps them from being shown or stored. Secrets held by the runtime print as `[redacted]`, and errors from GitHub are searched for common credential formats before they are shown.

Owners choose permitted providers and models by task, complexity, and risk. Escalating after an unsuccessful attempt requires remaining budget and an approved destination for the project's data. An unavailable provider cannot authorize sending private code elsewhere.

## Budgets and circuit breakers

Support subscriptions, metered APIs, and local execution. Let owners limit concurrent implementers and reviewers, task runtime, attempts, disagreement rounds, generated tickets, tokens, requests, per-ticket cost, weekly and monthly AI spending, and monthly infrastructure spending. Distinguish enforceable caps from estimated costs. The design sets no universal dollar limits.

The runtime keeps a ledger with one entry per run. A repeated start or result changes nothing. Starting a run reserves everything its caps have left, unless the caller asks for less so that parallel runs can share it. Finishing it replaces the reservation with actual use.

New work is denied when a concurrency slot, attempt, ticket limit, weekly limit or monthly limit has nothing left. The result names each limit and says whether waiting for active runs could free it. An active implementation counts as an attempt until it finishes. Outages count toward spending but never toward attempts. Reaching `maxGeneratedTickets` stops ticket creation by agents and lets other work on the ticket continue. The one ticket that tracks the repair of a failed merge does not count.

Runtime is a limit the runtime can enforce. Tokens, requests and costs depend on what the provider reports, so a run can exceed its share before it stops, and the next run sees the difference. Totals say when they include estimates. A run whose use is unknown is charged everything it was given. One that got no credential, or whose first request the provider refused, is charged nothing. Weeks and months start at 00:00 UTC, a week on [the day the project chose](configuration.md#limit-spending). A run counts toward the week and the month it started in. People see the cost of a ticket [on the ticket and its pull request](configuration.md#show-what-tickets-cost).

`maxDisagreementRounds` limits how often an author can dispute what reviewers keep finding. A cap that is not configured is not enforced.

### Disputes between agents

Where the owner [allows it](configuration.md#let-an-agent-settle-disputes), an agent that had no part in a change can decide [that a disputed finding does not block it](ticket-lifecycle.md#when-the-author-and-a-reviewer-cannot-agree). That gives away a look by a person, so it is off by default, and it stays narrow:

- The factory chooses the agent by rules. Neither side can, and an agent that worked on the ticket or reviewed it is refused.
- It can only set aside findings that the author disputed and the reviewer then repeated, with the same words, or for the same line of the same commit. A new finding elsewhere in the file blocks like any other. One that replaces the disputed finding on exactly that line cannot be told apart, so the agent is told to leave it to a person. The decision changes nothing about failed checks, missing reviews, protected changes, or people who ask for changes.
- Critical findings are never given to it, whoever made them. Reviewers use that word for lost or exposed data and for work that cannot be used. Findings of the security review are not given to it either.
- The factory goes by how severe a finding is called and by who made it, because it cannot judge what a finding is about. If another reviewer calls a security problem only major, the agent is told to leave it to a person when in doubt, but nothing enforces that.
- It reads words that either side wrote, and the code of the change. Both can try to talk it into something, as with any review. What it may do is limited by the points above, not by its judgment.

### Pauses

The factory counts problems across all tickets. When there are too many of one kind, it pauses what they affect and leaves the rest running. The project [sets the numbers](configuration.md#set-the-circuit-breakers).

| Breaker | Counts | Pauses |
| --- | --- | --- |
| `failedImplementations` | Runs in a row that delivered no usable change | Implementation |
| `failedChecks` | Changes in a row that failed the project's checks | Implementation |
| `outages` | Runs in a row that ended without a result | Implementation and reviews |
| `unresolvedDisputes` | Disputes that ended at `maxDisagreementRounds`, or that began after [an agent had settled one](#disputes-between-agents) | Implementation |
| `failedVerifications` | Merges in a row that failed on the development branch | Merges |
| `createdTickets` | Tickets that the factory opened | Tickets of its own |
| `dailyAiCost` | What runs cost that ended in the last 24 hours | Implementation and reviews |

A problem counts for a week. A pause takes effect with the result that caused it, in the same save. Runs that already started end normally.

- **Implementation and reviews:** no new run gets a ticket. Triage and verification continue.
- **Merges:** the `merge-eligibility` check of every commit that was ready or [cleared](#clearances) changes to "Merges are paused". The factory's own pull request that repairs the development branch is exempt. A cleared one is not. GitHub stops a merge only where a branch rule requires this check.
- **Merges by the factory:** they stop too, apart from that repair. It goes before all others, and needs the same checks, reviews and approvals as any change.
- **Tickets:** a failed merge is still recorded and reported on its own ticket.

The factory opens an issue that lists what happened. A person ends the pause by closing that issue. The factory checks on GitHub that they have write access. It opens the issue again when somebody else closed it, or a commit or a merged pull request did. Every pause needs such a decision, and counting starts again after it.

Counting repeated rollbacks and incidents is part of the [recovery proposal](specs/v0.7.0.md).

### Switches

A pause comes from the factory. A person who wants to stop the factory uses a switch. [`FACTORY_ENABLED` stops all of it](delivery.md#stop-the-factory-and-start-it-again). [Others stop one kind of work](delivery.md#stop-one-kind-of-work).

The factory asks GitHub for `FACTORY_ENABLED` before each thing it writes there, and for another switch right before what that one governs, with a token that can only read variables. Only [the end of what already happened](delivery.md#how-a-switch-behaves) goes into its records without asking. A value other than `true`, and one that it cannot read, holds it back. Only a variable that does not exist leaves it on.

The switches are repository variables, so these can change them:

- everyone with write access to a repository of an organization, and every collaborator of a personal repository
- every App and token with write access to Variables

That is no protection against people who can write to the repository. Those people can already authorize work and end a pause. The factory itself may only read the switches, and agents have no access to them at all. [Setup](installation.md#provision-github) creates missing ones with the access of the person who runs it, and changes none. The [audit record](#audit-records) of an operation that a switch stopped names the switch, its value and when GitHub says it last changed. GitHub does not tell the factory who changed it. [A decision record](adr/0014-switches-in-repository-variables.md) has the reasons.

## Audit records

Record the initiator, task, agent, provider, model, skill versions, permissions, revision, supporting evidence, approvers, cost or estimate, and outcome for consequential operations. Exclude secrets, unnecessary private information, and raw reasoning transcripts.

The factory keeps one file for each ticket, `audit/<ticket>.json`, on [its Git reference](adr/0009-state-on-a-git-reference.md). A decision is saved together with its entry. What a run was given follows before its agent starts. These are the kinds of entries:

- `event`: what moved the ticket, from which state to which, for which commit. `by` names the person who authorized, approved, merged or returned it, as GitHub reported them. Without it, the factory decided. For a merge that the factory made, it names the engineering App. `via` names the App that passed on an authorization for that person.
- `run-started`: the agent, task, provider, model, permissions, limits, who authorized the work (`initiator`, and `initiatedVia` when an App passed it on), and the commits and digests of everything the agent was given. Without `model`, the provider chose.
- `adjudicated`: what an agent with no part in the change [decided about a dispute](#disputes-between-agents). It has the run, the agent, the commit, and for each finding who made it, the decision and the reason.
- `run-ended`: the outcome, a short reason, and what the run used. `estimated` marks costs that nobody billed. A run that reported after it was given up has a second one. `heldBy` names the switch that stopped a run.
- `held-back`: an `operation` that a switch stopped, such as `review` or `open-corrective-ticket`, and `heldBy`, which has the switch, its value and when it last changed. While `FACTORY_ENABLED` is off, the factory writes no such entry, because it writes nothing. Nor does it for a switch that it could not read.
- `merge-planned`: why a change qualified, saved before the factory asks for [its merge](ticket-lifecycle.md#merges-by-the-factory). It has the commit, the branch and its latest commit at that moment, the method, who authorized the work (`initiator`), who approved exactly this commit, the reviews that counted, the runs that settled a dispute about it (`adjudications`), and digests of the approved words and of the settings. `isBehind` says that the commit lacked the latest one of the branch, which [the project allows](configuration.md#choose-whether-pull-requests-must-be-up-to-date).
- `merge-ended`: what became of it, under the same `id`. `outcome` is `merged`, `withdrawn` (something changed first, so the factory did not ask), `refused`, `not-merged` (the answer got lost, and nothing was merged), `unknown` (a person has to look) or `settled-by-person`. A merge has `mergeCommit`, `by` and the checks that had passed.

A [clearance](#clearances) has no ticket, so it is not in these files. The check on its commit names the admin, and GitHub keeps the history of the label.

`operations.json` beside them holds each pause with its cause and who ended it. Prompts, answers and transcripts are left out. Reasons are cut short, and common credential formats are removed from them. No filter knows every secret, so agents get none [but their own](#credentials-and-provider-selection). Read the records with:

```sh
git fetch origin refs/factory/state
git show FETCH_HEAD:audit/7.json
```

These records can be changed or deleted by anyone who can push to the repository. The factory never deletes them. Support external append-only storage later for stronger retention guarantees. The [reporting proposal](specs/v0.8.0.md) explains how missing or mutable evidence affects conclusions.
