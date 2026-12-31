# Software Factory v0.1.0

This is the v0.1.0 parent Specification. See the [five workstreams and subsequent releases](specs/README.md) for detailed acceptance criteria and implementation evidence.

## Problem Statement

A maintainer can ask an agent to change code but still has to choose expertise, track retries, relay review comments, and reconstruct which revision was tested. Giving every specialist broad credentials would put the whole repository at risk.

## Solution

Install a project-owned engineering team. Starting with an authorized GitHub issue, the factory prepares a pull request, checks it, coordinates independent review and rework, and leaves the merge to a human. It verifies the merged revision before closing the ticket. This is the target for the first release, not a claim of current functionality.

## User Stories

1. As a maintainer, I want a dry run so I can spot conflicts before setup.
2. As an owner, I want to approve scopes so the installation has only necessary access.
3. As a developer, I want technology discovery so the team fits my project.
4. As a maintainer, I want pinned skill versions so a retry uses known guidance.
5. As a contributor, I want actionable validation errors so I can repair broken team definitions.
6. As an operator, I want offline simulation so I can evaluate cost and risk without invoking an agent.
7. As an owner, I want trusted authorization so outside requests cannot spend my budget.
8. As a planner, I want blocked work held until its dependencies are complete so that a missing prerequisite cannot trigger premature work.
9. As a reporter, I want an unclear ticket returned with a concrete question so I can unblock it.
10. As a lead, I want a fresh workspace so unrelated work cannot affect my result.
11. As a reviewer, I want a PR linked to its ticket with tests and scope so I can verify the change.
12. As a specialist, I want review assignments based on the actual diff so unexpected changes receive coverage.
13. As a reviewer, I want findings tied to the current revision so stale approvals cannot authorize changes.
14. As a lead, I want failure evidence on the same PR so I can correct specific defects.
15. As a maintainer, I want bounded retries so an unresolved dispute returns to me.
16. As a human approver, I want protected changes clearly identified so I can intervene.
17. As a maintainer, I want final merge authority throughout the MVP so I can assess automation quality.
18. As a reporter, I want closure after development verification so a broken merge stays visible.
19. As an operator, I want replay-safe recovery so interruptions cannot duplicate a PR or consume two attempts.
20. As an owner, I want secrets excluded from audit records so I can share evidence safely.
21. As an owner, I want reversible installation so existing resources survive removal.

## Implementation Decisions

Use the shared TypeScript runtime and GitHub-backed state described in the architecture decisions. Start with GitHub Apps, GitHub Actions, Claude Code and the twelve-member TypeScript team. The orchestrator applies rules before model recommendations. Run agents without write credentials. Validate outputs and authorize writes separately. Record actor, revision, skill versions, checks and outcome. Default to three unsuccessful attempts with infrastructure accounting separate. Respect security profiles, budget controls and protected human approvals.

## Testing Decisions

Use the CLI against disposable repository fixtures as the main behavioral boundary. Observe output, exit codes, file changes and external operations recorded by fake adapters. Exercise the same planner from Actions. Test contracts where credentials or services cross boundaries. Replay stale events, concurrency, malformed results, denied writes, provider failures and interrupted handovers. The registry tests establish the first local examples. Run live certification only with explicit authorization.

### Acceptance criteria

| Exercise | Required outcome |
| --- | --- |
| [Foundation](specs/foundation.md) | Invalid dependencies, untrusted overrides and exhausted limits stop the affected operation before dispatch. |
| [Installation and orchestration](specs/installation-and-orchestration.md) | The approved plan is repeatable and reversible. Offline replay explains both progression and refusal without side effects. |
| [GitHub integration](specs/github-integration.md) | Competing deliveries reserve once. An interrupted write reconciles against current evidence. |
| [Agent execution](specs/agent-execution.md) | An authorized change produces one evidenced PR. Invalid or substituted results cannot publish. |
| [Review and certification](specs/review-and-certification.md) | Rework receives fresh independent review. A human merges. Failed verification prevents closure. All eighteen live checks have release-specific evidence. |

## Out of Scope

Automatic merge, unattended prompt intake, additional execution providers, production release and recovery, and factory self-maintenance follow in later releases. A dashboard is optional. Interactive planning skills remain available.

## Further Notes

The [runbook](certification.md) covers every item in the [release checklist](roadmap.md#certification-checklist). Track live results in [#32](https://github.com/JamesWJager/Software_Factory/issues/32). The product name is provisional for package publication.
