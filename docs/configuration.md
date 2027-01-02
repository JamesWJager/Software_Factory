# Project configuration (v0.1.0)

Use `.factory/config.yml` in a consumer project. The smallest valid document is
`{}`. Defaults are version 1, the bundled fullstack-typescript team, team security
profile, assisted autonomy (level 1), Claude Code, and three unsuccessful attempts.
Levels 1–4 are supported. People merge, unless a project at level 4
[lets the factory do it](#let-the-factory-merge-by-itself) in a setting of its own. Configuration validation does not grant any permissions or activate automation.

Editor schema: [project-config.schema.json](../schemas/project-config.schema.json).
Regenerate it with `pnpm build` then
`node dist/apps/cli/src/main.js config-schema > schemas/project-config.schema.json`.
Use `node dist/apps/cli/src/main.js config-validate [path]` to validate a file.

Example (explicit choices, not default caps):

```yaml
version: 1
team: fullstack-typescript
securityProfile: team
autonomyLevel: 3
execution:
  provider: claude-code
  model: claude-sonnet
budgets:
  maxAttempts: 3
  maxConcurrentImplementers: 2
  maxConcurrentReviewers: 3
  maxRuntimeSeconds: 600
  maxTokensPerTicket: 10000
  maxCostPerTicket: 5
credentials:
  providerSecret: CLAUDE_API_KEY
identities:
  engineering: { appId: 11 }
  review: { appId: 22 }
```

Other optional budget fields: `maxDisagreementRounds`, `maxGeneratedTickets`,
`maxRequestsPerTicket`, `maxWeeklyAiCost`, `weekStartsOn`, `maxMonthlyAiCost`, and
`maxMonthlyInfrastructureCost`.
Counts and durations are positive integers; costs are positive numbers.
Omitted optional caps do not imply authorization or unlimited spending. No universal
cost limits are imposed. See [how to limit spending](#limit-spending) and
[how budgets are counted](security.md#budgets-and-circuit-breakers).

Use `node dist/apps/cli/src/main.js permissions [path]` to see the operations each
role receives and the categories of change that need human approval. The
[security policy](security.md) describes both. The command explains the file it is
given; it does not verify that the file comes from a trusted revision.

## Limit spending

Three limits and a daily pause keep spending in hand. Each is optional, and you can combine them:

```yaml
budgets:
  maxCostPerTicket: 5
  maxWeeklyAiCost: 25
  weekStartsOn: wednesday
  maxMonthlyAiCost: 80
breakers:
  dailyAiCost: 15
```

| Setting | Covers | When it is used up |
| --- | --- | --- |
| `maxCostPerTicket` | One ticket, for as long as it exists | A person takes over the ticket |
| `dailyAiCost` | Runs that ended in the last 24 hours | The agents [pause](security.md#pauses), and the factory opens an issue. Close it, and they go on with a new count |
| `maxWeeklyAiCost` | Seven days from 00:00 UTC on `weekStartsOn`, which is Monday unless you choose another day | Tickets wait, and go on by themselves in the next week |
| `maxMonthlyAiCost` | A calendar month from 00:00 UTC on the 1st | Tickets wait, and go on by themselves in the next month |

**To change one,** start [the guide](installation.md#set-up-with-the-guide) again, which offers all of them in its first step. If you wrote or edited `.factory/config.yml` yourself, change it there. Either way the change counts once it is on the default branch.

- **Together:** all of them apply. A run gets no more than what the tightest of the ticket, weekly and monthly limits has left. When the week or the month is used up, a comment on the waiting ticket names the limit and the day on which work goes on.
- **After a reset:** the factory looks for waiting tickets once an hour, so they start a little after midnight.
- **Small remainders:** a run also starts when only a few cents are left. It then stops early, and that uses up one of the ticket's attempts.
- **Another first day:** if you change `weekStartsOn`, the week is counted from the new day at once. What was spent before that day no longer counts.
- **Claude subscriptions:** the amounts are what Claude Code estimates the work would cost through the API. Your plan does not bill them, and they do not say how much of your plan is used. Treat them as a way to say how much the factory may do.
- **The week of your plan:** Claude gives each account [a day and time of its own](https://support.claude.com/en/articles/11647753-how-do-usage-and-length-limits-work) for its weekly reset, and shows it under **Settings > Usage**. Set `weekStartsOn` to that day. The factory does not read your plan's limits and always starts at 00:00 UTC, so the two can be a day or a little more apart.

Versions of the factory from before the weekly limit refuse a file that contains `maxWeeklyAiCost` or `weekStartsOn`, and do no work with it. So [upgrade the factory in your project](installation.md#upgrade-to-a-newer-version) first.

## Connect the GitHub Apps

The factory acts on GitHub as two Apps. The `engineering` App publishes the work
of the agents that write code, and manages tickets. The `review` App publishes the work
of the agents that review code, and the checks. Many agents can do both, so what an agent did
decides which App publishes it, not its name. The two Apps must have different App IDs
and keys, because GitHub does not let the App that publishes a pull request approve it.
Neither key may be the provider credential, which agents receive. Giving individual
specialists their own App is not supported yet. Keep each private key
in a GitHub Actions secret named `FACTORY_ENGINEERING_KEY` or `FACTORY_REVIEW_KEY`, or
set `privateKeySecret` to another name.

| App | Repository permissions |
| --- | --- |
| `engineering` | Contents, issues and pull requests: write. Checks, commit statuses and variables: read |
| `review` | Checks and pull requests: write. Commit statuses and contents: read |

[The guide](installation.md#set-up-with-the-guide) opens the form for each App with these permissions filled in, and checks them afterwards. Install both on the project's repository. Keep their keys in the environment
`factory-trusted` and the provider credential in `factory-agents`.
[Provisioning](installation.md#provision-github) creates both.

### Add the permission for the switches

An engineering App from before [the switches](delivery.md#emergency-controls) cannot read variables. Without that permission the newer factory does no work at all, because it cannot know whether you turned it off. Nothing gets lost, and the log names the permission. Add it before you merge the newer version:

1. Open the engineering App in your GitHub settings under **Developer settings**, **GitHub Apps** and **Edit**.
2. Under **Permissions & events**, **Repository permissions**, set **Variables** to **Read-only**, and save.
3. Press **Install App** and the gear, and accept the new permission. Every account where the App is installed has to accept it.

The older version goes on working with the new permission. The review App needs no change.

### Use the same Apps for several projects

Projects under the same GitHub account or organization can share one pair of Apps. A
private App can only be installed on the account that owns it, so projects under
another owner need a pair of their own.

Install the Apps with **Only select repositories** and add each project's repository
there. In every project, use the same two App IDs in the configuration and store both
keys in the environment `factory-trusted`. The factory asks GitHub for a token limited
to the project's repository and refuses one that reaches further.
[The guide](installation.md#use-the-apps-you-already-have) finds the pair in your other
projects and offers it for the next one.

Every project then holds the same keys. Someone who gets hold of one can act as that
App on every repository where it is installed. Create a separate pair for a project
that is sensitive or that people you trust less can administer. To replace a key,
generate a new one, update it in every project, and then delete the old one.

### Let an App approve work for you

By default, a `ready-for-agent` label that a GitHub App adds for you approves nothing. If you want an assistant to start tickets for you, name the App it uses:

```yaml
authorization:
  viaApps: [1236702]
```

`viaApps` holds App IDs. The number above belongs to the GitHub App of Claude. To find another one, open the timeline of an issue that the App labeled (`GET /repos/{owner}/{repo}/issues/{number}/timeline`) and read `performed_via_github_app.id`.

The App has to act for a person who has write access. A label that it adds in its own name does not count. The factory's own two Apps cannot be listed. A ticket that waits for a human, in `ready-for-human`, still takes a label of your own. Read [what this gives away](security.md#approvals-through-an-app) first.

## Connect Claude Code

The factory implements tickets from `autonomyLevel: 2` and reviews pull requests from level 3, which also needs `identities.review`. Name the secret with your Claude credential in `credentials.providerSecret`. It can be an API key, or a subscription token made with `claude setup-token`. Costs in the budget are Claude Code's own estimates and can differ from your bill. See [how a run is limited](security.md#claude-code).

## Name the project's checks

The factory reviews a change after every check that ran on it has passed. It needs no list for that. Two optional lists make it stricter and faster:

```yaml
checks:
  required: [test, lint]
  workflows: [CI]
```

- `required` names checks, usually jobs, that must have run. If one of them stays away, the ticket goes to a human.
- `workflows` names the workflows, by their `name`, whose end the factory waits for, on pull requests and on the development branch. Without this list, or with checks of other services, it looks once an hour. Setup suggests every named workflow that runs on a push or a pull request. Run setup again after you change it.

## Choose whether pull requests must be up to date

While a finished pull request waits, others get merged. Decide whether it may still be merged when it lacks their changes:

```yaml
pullRequests:
  requireUpToDate: false
```

| | `false`, the default | `true` |
| --- | --- | --- |
| **Merging** | You can merge a finished pull request at any time, unless both sides changed the same lines | You can merge one only when it contains the latest default branch |
| **Changes that only break together** | Show after the merge, when the factory checks the default branch. It then pauses merges and opens a ticket for the repair | Show before the merge, on the pull request |
| **Cost** | Each change is reviewed once, unless a conflict in it has to be settled | A merge makes the next pull request go through its checks and paid reviews again |
| **Your approval** | Stays valid until somebody pushes | Has to be given again after an update, where a change needs one |
| **Conflicts** | You resolve them on the pull request. Where the factory [merges by itself](#let-the-factory-merge-by-itself), an agent does, within the limits of the ticket | An agent resolves them, within the limits of the ticket |

Leave it off when you merge a few changes a day that rarely touch each other. Turn it on when a broken default branch is expensive, for example because it deploys by itself, or when changes often affect each other.

When it is on, the factory [updates finished pull requests by itself](ticket-lifecycle.md#keeping-pull-requests-up-to-date), one at a time. `maxUpdates` sets how often it does so for one ticket before it leaves the button to you. The default is 3. Where the factory merges by itself, the same number limits how often an agent settles a conflict, also when the setting is off.

The ruleset on GitHub has to say the same. [Provisioning](installation.md#provision-github) creates it to match, and tells you what to change when it exists already.

## See the order of merges

At level 4 the factory shows in which order it would merge its finished pull requests. **The level alone merges nothing**, so you can look at that first without risk.

```yaml
autonomyLevel: 4
```

Everything from level 3 stays the same. In addition, a comment on each finished pull request says [when its turn is and what it waits for](ticket-lifecycle.md#the-order-of-merges). No project gets this level by itself. You choose it here or in step 1 of [the guide](installation.md#set-up-with-the-guide).

To go back, choose level 3. The comments then say that people merge. If you choose level 4 again later, each pull request still has its turn from before.

## Let an agent settle disputes

The agent that wrote a change can [dispute a finding](ticket-lifecycle.md#corrections-after-a-review), and the reviewer can stand by it. If they go on like that, a person decides. To let an agent that had no part in the change decide instead, turn this on:

```yaml
adjudication: true
budgets:
  maxDisagreementRounds: 2
```

It is off by default. While it is off, a person decides, as before. With it, [an uninvolved agent steps in](ticket-lifecycle.md#when-the-author-and-a-reviewer-cannot-agree) at the moment when the dispute would go to a person. That is after `maxDisagreementRounds`, or when `maxAttempts` is used up. Without `maxDisagreementRounds`, the attempts alone decide.

- **Cost:** one more run of an agent for each dispute that gets that far, and at most one decision for a ticket until a person hands it back. It counts toward the limits of the ticket, the week and the month like any run. If the decision asks for a correction, that costs what corrections always cost.
- **What stays with you:** whatever the agent cannot settle, critical findings, findings of the security review, failed checks, and every approval that a person has to give.
- **To stop it:** remove the line, or set it to `false`. Decisions from before then no longer count, and the findings block again. [`REVIEW_ENABLED`](delivery.md#stop-one-kind-of-work) holds these runs back too.

It needs autonomy level 3 or higher, and a team with at least one agent that may review and has neither worked on the ticket nor reviewed it. Versions of the factory that do not know this setting refuse a file with it, and cannot read the records of a ticket on which an agent was asked to decide. So [upgrade the factory in your project](installation.md#upgrade-to-a-newer-version) first.

## Let the factory merge by itself

Level 4 alone does not allow this. To allow it, name your default branch:

```yaml
autonomyLevel: 4
pullRequests:
  mergeInto: main
```

From then on, **the factory merges its own pull requests into that branch, and nobody is asked before each one**. It merges [one at a time and checks each result](ticket-lifecycle.md#merges-by-the-factory) before it goes on. A [protected change](security.md#profiles) still waits for a person's approval. Pull requests by people stay with people.

When one of its pull requests conflicts with the default branch, [the agent that wrote it settles that](ticket-lifecycle.md#when-a-pull-request-is-behind-or-conflicts), and the others go on. That costs a run and new reviews, within your limits.

Without `mergeInto` the factory merges nothing. So an upgrade never starts automatic merges, not even in a project that chose level 4 when that only showed the order. The guide asks this as a question of its own when you choose level 4.

**To stop it:** set [`MERGE_ENABLED`](delivery.md#stop-one-kind-of-work) to `false`, which works at once. To stop allowing it, remove `mergeInto`.

The guide, `setup`, `plan`, `provision` and [`simulate`](simulation.md) name what automatic merging needs:

| What | Needed |
| --- | --- |
| Target branch | `mergeInto` names the default branch of the repository. With any other branch, nothing is merged |
| Access | The engineering App's write access to Contents, which it already has. Merge commits have to be allowed in the settings of the repository, because the factory merges in no other way |
| Branch rule | A ruleset that is on and requires `Factory / merge-eligibility` from the review App, as [provisioning](installation.md#provision-github) proposes it. What it says about being up to date has to match [your setting](#choose-whether-pull-requests-must-be-up-to-date). The older kind of branch protection does not count. The engineering App must not be on the list of those who may bypass the rule |
| Switches | [`MERGE_ENABLED` and `REVIEW_ENABLED`](delivery.md#stop-one-kind-of-work) are `true` or do not exist |

They also warn you when a merge can start a deployment, and list the workflows in question. The factory goes by names and commands such as `deploy`, by environments, and by whether a workflow runs after a push to the default branch, after another workflow, or when a pull request is closed. Workflows that it cannot read are listed too, so that you can look yourself. It cannot see a service outside GitHub that deploys by itself.

Versions of the factory that do not know level 4 or `mergeInto` refuse a file with it, and do no work at all. So [upgrade the factory in your project](installation.md#upgrade-to-a-newer-version) first.

## Show what tickets cost

The factory says on each ticket and on its pull request what the work has cost so far, next to `maxCostPerTicket`. This is on by default:

```yaml
showCosts: true
```

Set it to `false`, or change **Show costs** in step 1 of [the guide](installation.md#set-up-with-the-guide), and the factory stops writing and changing these comments. It still counts everything, and your limits work the same. A comment about a limit that a ticket or the project reached still names the amounts. Cost comments from before stay as they are, and you can delete them.

- **One comment on each:** it changes each time a run of an agent ends that cost something. GitHub notifies people about the first version only. A change starts no work, and no review or approval becomes invalid. A new limit shows after the next run.
- **What counts:** every run on the ticket that has ended, for writing and for reviewing. When a ticket needs a second pull request after a merge, that one shows the total of both, and the first keeps the amount from before. A ticket that the factory opens for a repair has a cost of its own.
- **How sure it is:** Claude Code estimates costs, so your bill can differ, and with a subscription there is no bill for them. What is only set aside for a run that did not say in time what it used is named separately.
- **Who sees it:** everybody who can read the ticket. In a public repository that is everybody. In such a repository the factory's [own records](security.md#audit-records) are public too, and they hold the same numbers whatever this setting says.

An installed project shows costs after its next update, unless you turn that off. Tickets that are already finished get no comment. Going back is limited. A factory from before this setting refuses a configuration that has it, and cannot read the records of a ticket whose cost still has to be shown. Set it to `false`, start the workflow once by hand, and then remove the line. Remove the [settings for the week](#limit-spending) too, and read [what the switches leave behind](delivery.md#stop-one-kind-of-work).

## Set the circuit breakers

`breakers` sets how many problems of a kind [pause the factory's work](security.md#pauses) until a person resumes it. These are the defaults:

```yaml
breakers:
  failedImplementations: 5
  failedChecks: 5
  outages: 5
  unresolvedDisputes: 3
  failedVerifications: 1
  createdTickets: 5
```

`dailyAiCost` has no default. Set it to pause all agents once their runs of the last 24 hours cost that much. `unresolvedDisputes` counts only with `maxDisagreementRounds`, or when agents disagree again after [another one settled a dispute](#let-an-agent-settle-disputes).

## Size the work

`complexity` sets the most files and lines a trivial, small or medium change may
have. Anything larger is split into smaller tickets first. These are the defaults:

```yaml
complexity:
  trivial: { files: 1, lines: 20 }
  small: { files: 5, lines: 200 }
  medium: { files: 20, lines: 800 }
```

Each size must be at least as large as the one before it.

## Keep credentials out

Credential fields accept only uppercase GitHub Actions secret names, never values.
The schema rejects unknown fields even inside nested sections and recognizable
credential formats; arbitrary strings disguised as identifiers cannot reliably be
identified as secrets. Do not put actual credentials in any configuration field.
Team and model names are lowercase slugs.

## Customize the team

Set `team` to a team the factory ships and list any specialists you do not need in
`disabledAgents`. Add your own under `.factory/agents/<id>/AGENT.md`, with local
guidance under `.factory/skills/<name>/SKILL.md`. A local agent can
[extend a built-in one](agents.md#compose-a-specialist), including a disabled one.

Run `node dist/apps/cli/src/main.js team [project]` to see the resolved team. The
command fails if an override:

- replaces a built-in agent or a pinned skill
- disables a reviewer listed under `required` in the shipped team definition, or
  gives a local agent that reviewer's capability
- refers to a missing team, agent, skill, bundle or task
- uses a symbolic link in the configuration, local agents or local skills

Local agents receive the same [role permissions](security.md#authorize-the-work) as
built-in ones and cannot grant themselves more. The output includes a digest for
each local agent and skill so a later run can detect a change. The command reads the
directory it is given; it does not verify that it comes from a trusted revision. A
project `factory.lock` and `.factory/policies/` have no effect yet.
