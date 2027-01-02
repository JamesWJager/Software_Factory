# Delivery and incident recovery

This design describes planned behavior. Each project controls its release schedule, approval requirements, and permitted recovery actions.

The [staging](specs/v0.5.0.md), [deployment](specs/v0.6.0.md) and [recovery](specs/v0.7.0.md) Specifications give the acceptance criteria for these stages. Each stage needs its own evidence. A verified development merge alone cannot authorize a deployment.

## Select a delivery path

| Preset | Default branch sequence |
| --- | --- |
| Simple | Feature → Main |
| Standard | Feature → Development → Main |
| Full | Feature → Development → Staging → Main |

Branch names are configurable. Full is recommended for autonomous delivery and defaults to nightly staging promotion. Projects may instead promote after every successful development merge, weekly, manually, or after a configured count of completed tickets.

A project can freeze a [release candidate](adr/0005-release-candidates.md) while unrelated work continues. If staging verifies commit A and development has advanced to B, only A has earned promotion. Record the commit, artifact digests, configuration version, and verification evidence for each deployment.

## Verify the change

During onboarding, discover existing CI checks, preserve them, agree which are mandatory, and generate missing checks on request. The target matrix below describes coverage. Remote end-to-end runs require explicit opt-in. Projects may supply externally managed results tied to the candidate. A missing required result leaves that stage pending.

| Stage | Default checks |
| --- | --- |
| Pull request | Lint, types, affected unit and end-to-end tests, targeted integration tests, smoke tests, then independent AI review |
| Development | Production build, integration tests, smoke tests |
| Staging | Lint, types, full unit and end-to-end suites, production build verification, integration and smoke tests, release review |
| Production | Explicitly approved production-safe smoke checks and health monitoring |

Staging reviewers examine the combined changes since the previous release against the original specifications. They check cross-feature interactions, architecture, security, regression risks, migration compatibility, and performance. For example, a caching change and an authorization change may pass independently while exposing another user's data together.

## Deploy and observe

A common deployment interface keeps infrastructure commands outside the orchestrator. Initial targets are existing GitHub Actions deployment workflows, Docker Compose, and AWS Lightsail as the first reference implementation. Implement standard replacement first. Providers can advertise support for rolling, blue-green, and canary releases.

After deployment, run immediate health checks and compare signals against a baseline for a configurable observation period. Integrate external monitors and configure thresholds for errors, exceptions, latency, database connectivity, container health, background jobs, and critical business operations.

## Recover safely

Deterministic orchestration evaluates evidence against project thresholds. Agents may investigate ambiguous signals and recommend action. Automatic rollback requires explicit project authorization, sufficient evidence, a verified previous release, and a compatible database state. Escalate to a human when compatibility is uncertain or recovery is unsafe.

| Severity | Default response |
| --- | --- |
| P0 · Outage or data integrity threat | Contain immediately, pause releases, notify the owner, and roll back when safe and authorized. |
| P1 · Major regression | Open an urgent ticket and roll back when attributable to the deployment, safe, and authorized. |
| P2 · Partial degradation | Investigate and create a prioritized ticket. |
| P3 · Minor defect | Create a standard ticket. |

Prefer backward-compatible expand-and-contract migrations. Require human approval for destructive migrations. Rehearse on an isolated representative database, verify backups before production migrations, and check previous application compatibility. Never restore a production database automatically.

Within the configured autonomy level, investigate the cause, create deduplicated tickets for the fix, regression tests, and prevention, then follow the ordinary implementation, review, and staging process. By default, a human must authorize resuming production deployments after a critical incident.

## Emergency controls

An owner stops the factory, or one kind of its work, with a switch. Each switch is a [GitHub repository variable](adr/0014-switches-in-repository-variables.md). `FACTORY_ENABLED`, `IMPLEMENTATION_ENABLED`, `REVIEW_ENABLED`, `MERGE_ENABLED` and `TICKET_CREATION_ENABLED` work. The others are planned. A project whose pinned version is older than that has to disable the workflow in GitHub Actions instead.

Recheck applicable controls immediately before consequential operations. Turning off forward deployments leaves investigation, development, review, and separately authorized automatic rollback available. Turning off the master switch blocks both forward deployments and automatic rollback. Neither switch grants authority on its own. A disabled mandatory review blocks progression.

| Control | Operation governed | Added in |
| --- | --- | --- |
| `FACTORY_ENABLED` | Master automation switch | [v0.2.0](specs/v0.2.0.md) |
| `IMPLEMENTATION_ENABLED` | Starting implementation work, corrections included | [v0.2.0](specs/v0.2.0.md) |
| `REVIEW_ENABLED` | Automated reviews | [v0.2.0](specs/v0.2.0.md) |
| `MERGE_ENABLED` | Automatic merges | [v0.2.0](specs/v0.2.0.md) |
| `TICKET_CREATION_ENABLED` | Automated ticket creation | [v0.2.0](specs/v0.2.0.md) |
| `DEPLOYMENT_ENABLED` | Forward deployments | [v0.6.0](specs/v0.6.0.md) |
| `AUTO_ROLLBACK_ENABLED` | Automatic application rollback | [v0.7.0](specs/v0.7.0.md) |

### Stop the factory and start it again

1. Open your repository on GitHub, then **Settings**, **Secrets and variables**, **Actions** and the tab **Variables**.
2. Under **Repository variables**, edit `FACTORY_ENABLED` and set the value to `false`. [Setup](installation.md#provision-github) created it. If it is missing, add it.
3. To stop an agent that is already running, also cancel its run in the **Actions** tab. Nobody knows what a cancelled run used, so the factory counts everything it was given. That can use up the ticket's limit, and then a person has to hand it back. Without a limit for the ticket it can use up the limit for the week or the month, and then every ticket waits.

To start the factory again, set the value to `true`, rather than deleting the variable, because the factory goes by the time of that change. Then open **Actions**, choose **Software Factory** and press **Run workflow**. It catches up at once. Without that, it does so at its next hourly start.

- **What the log says:** while the factory is off, each start of its workflow ends right away, and its log says why. Those jobs are green. They are red when the value is neither `true` nor `false` or cannot be read, because then somebody has to look.
- **Work that an agent finished meanwhile:** it is thrown away, and its cost counts. Another run starts once the factory is on again, and costs money again. If GitHub does not let the factory read the switch at that moment, the `publish` job fails instead. Run that job again, and it publishes the result.
- **Comments on a pull request:** one that the factory was about to write at that very moment can be missing afterwards, such as an agent's answer to its reviewers. The result itself is complete.
- **The merge rule:** it stays on, and waits for a check that the factory does not report meanwhile. A pull request that already has its green check can still be merged. For any other, turn the rule off while the factory is off.
- **New labels:** add `ready-for-agent` after you turn the factory on. An approval covers the words that the factory finds when it first looks, and others may have edited the ticket until then. The label that [lets a pull request through](ticket-lifecycle.md#pull-requests-by-people) is different, because it covers an exact commit. If you add it while the factory is off, it counts once the factory is on again, as long as the pull request still has that commit. For a pull request from a fork, add it again then.

### Stop one kind of work

Set the variable of that kind to `false` in the same place, or add it if it is missing. The rest of the factory goes on. To start that work again, set the value to `true`, and press **Run workflow** if it should go on at once.

| While this is `false` | What waits | What goes on |
| --- | --- | --- |
| `IMPLEMENTATION_ENABLED` | New code, and corrections after a review, failed checks or a conflict | Triage, reviews, and bringing finished pull requests up to date |
| `REVIEW_ENABLED` | Reviews by agents, [decisions about disputes](ticket-lifecycle.md#when-the-author-and-a-reviewer-cannot-agree), and merges by the factory. A change that needs a review cannot become ready to merge | New code, corrections, and decisions about changes that have all their reviews |
| `MERGE_ENABLED` | [Merges by the factory](ticket-lifecycle.md#merges-by-the-factory), repairs included. The comment with [the order of merges](ticket-lifecycle.md#the-order-of-merges) says so | Everything else, also merges by people and the checks after any merge |
| `TICKET_CREATION_ENABLED` | Nothing. The ticket of a broken merge says what failed. The factory opens no ticket for the repair, also not later | Everything else, and the issue that announces a pause |

- **What you see:** a ticket whose work waits gets a comment that names the switch and its value, once for each change of the switch. The log of a job that held something back says so too. Such a job is red when the value is neither `true` nor `false`, or cannot be read. If it also starts an agent for other work, it stays green, because a red one would stop that agent.
- **Projects that [require up-to-date pull requests](configuration.md#choose-whether-pull-requests-must-be-up-to-date):** the factory still updates a finished pull request that is behind while reviews are off. Nobody could merge it as it was, but it then waits for its new reviews.
- **Going back to an older version:** a factory from before these switches cannot work on a ticket that one of them held back. Finish those tickets first.
- **Approvals:** work that waited needs no new one. If somebody edits the ticket meanwhile, it does, as always.

### How a switch behaves

| Situation | Effect |
| --- | --- |
| The value is `true`, or the variable does not exist | On. The operation still needs everything else that authorizes it. |
| The variable has any other value | Off. The factory names a value that is neither `true` nor `false`. |
| GitHub does not answer, or the App lacks the permission | Nothing that the switch governs starts. The log of the job says why, and the factory tries again later. |
| The organization or an environment has a variable of the same name | No effect. Only the repository's own variables count. |

- **Work under way:** a switch takes effect before the next operation. It does not interrupt an agent. Cancel the workflow run to stop one early. Except for the master switch, what an agent delivers after a switch was turned off is still published.
- **Master switch:** while it is off, the factory starts nothing and writes nothing to issues, pull requests or checks. In its own records it may only finish what already happened: an operation that GitHub had accepted, or the end of a run with its cost. An agent whose run was already handed over still starts, because its job cannot read a switch. Checks from before stay on their commits and can be out of date, so look before you merge. Once the switch is on again, the factory first compares its records with GitHub and catches up, for example with merges to verify.
- **Merges:** `MERGE_ENABLED` covers merges by the factory, including those of repairs. The factory reads it last, right before it asks GitHub for a merge. So it also stops one that was planned already. People can still merge, and the factory still verifies the result, also of its own merges from before. Below autonomy level 4 the factory does not ask for this switch.
- **Tickets:** while `TICKET_CREATION_ENABLED` is off, a failed merge is recorded on its own ticket. The issue that announces a pause still opens, because a person ends the pause there.
- **Pauses:** switches and [pauses](security.md#pauses) are independent. Turning a switch on ends no pause, and ending a pause turns no switch on.
