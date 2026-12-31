# Software Factory specifications

Start with the [v0.1.0 parent](../spec.md) for the full journey from authorized Ticket to verified human merge. The five workstreams below expand that journey. Each later Specification describes the behavior added by one [roadmap](../roadmap.md) milestone. The sequence goes directly from v0.8.0 to v1.0.0.

## Where the project stands

At [4f785fd](https://github.com/JamesWJager/Software_Factory/commit/4f785fd03a443ef98166042213a0f3a96be6b61f) the implementation issues #2–#31 were closed. [Planning parent #1](https://github.com/JamesWJager/Software_Factory/issues/1) and [live Certification #32](https://github.com/JamesWJager/Software_Factory/issues/32) remained open. Use the individual issues and current code when the original parent checklist differs.

The [live results](https://github.com/JamesWJager/Software_Factory/issues/32#issuecomment-8250973995) and [human merge follow-up](https://github.com/JamesWJager/Software_Factory/issues/32#issuecomment-8258753421) reported 15 of 18 checks on `1da7412`. The outstanding evidence covered a repeat provision with nothing left to create, uninstall in the disposable repository and unaided setup by a new developer. [PR #70](https://github.com/JamesWJager/Software_Factory/pull/70) subsequently introduced configurable branch freshness. Authorization for a later revision is not a result. Keep the [release checklist](../roadmap.md#certification-checklist) tied to its own commit.

## Foundation through v0.1.0

| Specification | Phases | Existing work | Exit |
| --- | --- | --- | --- |
| [Foundation](foundation.md) | 0–3 | [#2](https://github.com/JamesWJager/Software_Factory/issues/2), [#3](https://github.com/JamesWJager/Software_Factory/issues/3), [#4](https://github.com/JamesWJager/Software_Factory/issues/4), [#5](https://github.com/JamesWJager/Software_Factory/issues/5), [#6](https://github.com/JamesWJager/Software_Factory/issues/6), [#7](https://github.com/JamesWJager/Software_Factory/issues/7) | Resolve the Team and explain effective permissions and limits |
| [Installation and orchestration](installation-and-orchestration.md) | 4–5 | [#8](https://github.com/JamesWJager/Software_Factory/issues/8), [#9](https://github.com/JamesWJager/Software_Factory/issues/9), [#10](https://github.com/JamesWJager/Software_Factory/issues/10), [#11](https://github.com/JamesWJager/Software_Factory/issues/11), [#12](https://github.com/JamesWJager/Software_Factory/issues/12), [#13](https://github.com/JamesWJager/Software_Factory/issues/13), [#14](https://github.com/JamesWJager/Software_Factory/issues/14) | Preview, install, simulate, diagnose and remove safely |
| [GitHub integration](github-integration.md) | 6 | [#15](https://github.com/JamesWJager/Software_Factory/issues/15), [#16](https://github.com/JamesWJager/Software_Factory/issues/16), [#17](https://github.com/JamesWJager/Software_Factory/issues/17), [#18](https://github.com/JamesWJager/Software_Factory/issues/18), [#19](https://github.com/JamesWJager/Software_Factory/issues/19), [#20](https://github.com/JamesWJager/Software_Factory/issues/20) | Provision, claim once and reconcile interrupted writes |
| [Agent execution](agent-execution.md) | 7–8 | [#21](https://github.com/JamesWJager/Software_Factory/issues/21), [#22](https://github.com/JamesWJager/Software_Factory/issues/22), [#23](https://github.com/JamesWJager/Software_Factory/issues/23), [#24](https://github.com/JamesWJager/Software_Factory/issues/24), [#25](https://github.com/JamesWJager/Software_Factory/issues/25) | Validate isolated work and publish one evidenced PR |
| [Review and certification](review-and-certification.md) | 9–10 | [#26](https://github.com/JamesWJager/Software_Factory/issues/26), [#27](https://github.com/JamesWJager/Software_Factory/issues/27), [#28](https://github.com/JamesWJager/Software_Factory/issues/28), [#29](https://github.com/JamesWJager/Software_Factory/issues/29), [#30](https://github.com/JamesWJager/Software_Factory/issues/30), [#31](https://github.com/JamesWJager/Software_Factory/issues/31), [#32](https://github.com/JamesWJager/Software_Factory/issues/32) | Require independent review, genuine correction and a verified human merge |

## Proposed release specifications

| Specification | Phase | Exit |
| --- | --- | --- |
| [v0.2.0 · Automatic merge](v0.2.0.md) | 11 | One integration at a time, verified repair and no bypass. A v0.1.0 project can be upgraded, and stopped with a switch |
| [v0.3.0 · Prompt intake](v0.3.0.md) | 12 | One idea submitted as an issue, approved scope and a recoverable dependency graph |
| [v0.4.0 · Provider choice](v0.4.0.md) | 13 | Two real providers under one execution and trust contract |
| [v0.5.0 · Staging](v0.5.0.md) | 14 | Only the frozen, independently reviewed candidate advances |
| [v0.6.0 · Deployments](v0.6.0.md) | 15 | The running artifact and health are verified against a baseline |
| [v0.7.0 · Recovery](v0.7.0.md) | 16 | Safe authorized recovery and demonstrated refusal when unsafe |
| [v0.8.0 · Reporting](v0.8.0.md) | 17 | Trace a regression to a reviewed prevention proposal |
| [v1.0.0 · Self-maintenance](v1.0.0.md) | 18 | Trusted predecessor review, independent installation and manual recovery |

## Use a Specification for planning

1. Select one outcome and read its numbered stories, decisions, acceptance examples and exclusions. Cite the document revision and story numbers in later work. Use the [glossary](../../GLOSSARY.md), [architecture](../architecture.md) and relevant ADRs for shared meaning.
2. Compare the current default branch, tests, open PRs, existing Tickets and live evidence with that outcome. Classify each behavior as demonstrated, implemented but unverified, missing or superseded. Preserve the evidence and decompose only the remaining work.
3. If the design has moved, reconcile the Specification and any affected decision record before decomposition. The proposed releases describe intended outcomes. They add no valid configuration keys, grant no Permissions and authorize no paid Runs.
4. When a maintainer requests decomposition, use the [tracker conventions](../agents/issue-tracker.md). Keep planning parents out of dispatch. Link existing work, record real dependencies and distinguish human Certification from automatable preparation. No Ticket identifier is reserved by this catalog.

## Shared acceptance rules

- **Keep authority separate.** Follow [security policy](../security.md). An Autonomy Level is a ceiling. An Agent recommendation, a scheduled Trigger, a completed prerequisite or a green status alone cannot authorize a write. Preserve protected human approval at every level.
- **Preview changes.** When a release adds configuration, expose it through canonical validation, editor support, installation preview and compatibility checks. Keep existing behavior on upgrade unless a reviewed migration says otherwise. From v0.2.0 on, show that the [upgrade command](v0.2.0.md) moves a project from the preceding release. Until v1.0.0 can convert state records, each release reads those of earlier ones as they are. Include secret references, required grants and external costs in the preview without exposing values.
- **Test behavior.** Exercise setup through the CLI on disposable fixtures. Replay automation through the shared runtime with fake services, including duplicate, concurrent, delayed and lost responses. Observe actual writes, denials and recovery. Use explicitly authorized, cost-bounded disposable environments for live Certification. Keep live AI and remote end-to-end work opt-in.
- **Prove the exit.** Identify evaluator and candidate revisions where applicable, environment, settings, expected and observed results, failed or skipped checks, redacted evidence and unresolved risk. A mock result demonstrates behavior under the supplied inputs. Live claims require live evidence.

## Current limits that affect later work

| Existing behavior | Consequence for planning |
| --- | --- |
| The [two Apps](../configuration.md#connect-the-github-apps) represent roles. [Forwarded approval](../adr/0011-approvals-through-named-apps.md) covers ticket text only. | Track the Agent independently. GitHub review attribution cannot prove whether a tool acted for a person. Do not delegate human review credentials to an Agent. |
| [Branch updates](../adr/0012-one-update-at-a-time.md) can already create merge commits on a PR branch. | v0.2.0 adds integration into the target. Preserve the current opt-in update setting, cost limits and workflow-file restrictions. |
| [Installation](../installation.md#provision-github) leaves provisioned GitHub resources under owner control. The [removal changes in PR #71](https://github.com/JamesWJager/Software_Factory/pull/71) affect which edited workflows remain. Check the revision under test. | Confirm remaining automation and credentials explicitly. An owner must approve taking over any existing resource. |
| [Run output](../security.md#check-what-a-run-left) shares workflow artifact storage and usage is provider-reported. | Record these limits when qualifying providers. A report alone cannot prove isolation or exact spend. |
| [State](../adr/0009-state-on-a-git-reference.md) can be changed by repository writers. Older readers may reject newer records. | Reports must disclose evidence gaps. Upgrade rehearsals need real format compatibility checks before a downgrade. |

## Decisions left to the project or release

The owner chooses branch names, schedules, budgets, environments, required checks, health thresholds and permitted data destinations. Preview those choices before activation. Select the second provider against the v0.4.0 contract and document supported rollout strategies per provider. Optional dedicated specialist Apps, a hosted dashboard, extra infrastructure providers and a marketplace carry no release commitment here.

One question still needs an answer before [v0.6.0](v0.6.0.md) and [v0.7.0](v0.7.0.md) are split into Tickets: which monitoring service comes first, and how the owner is notified.
