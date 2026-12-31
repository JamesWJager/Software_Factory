# Foundation · Trust the team before it runs

## Problem Statement

A maintainer wants to reuse a Next.js specialist across projects. A dependency can disappear, an inherited instruction can change, or a local override can quietly remove the only security reviewer. A list of agent names cannot tell the owner what will actually run or what it can do.

## Solution

Let the owner inspect a reproducible Team, its effective guidance, the operations each Role can request and the limits on a Run before giving the factory any credentials.

## User Stories

1. As a contributor, I want a clean build from the lockfile, so that I can verify the same distribution as CI.
2. As a maintainer, I want to inspect all twelve reference specialists, so that I can choose an initial Team.
3. As a specialist author, I want to combine React expertise with Next.js guidance, so that I can maintain shared instructions once.
4. As a reviewer, I want each Skill traced to a pinned source, so that I can explain drift after an upgrade.
5. As a project lead, I want to add local guidance and disable optional Agents, so that the Team fits my codebase.
6. As an owner, I want safe defaults and editor validation from one definition, so that a typo cannot silently grant access.
7. As an administrator, I want to inspect Permissions separately from Capabilities, so that expertise never implies authority.
8. As a security reviewer, I want mandatory reviewers and protected approvals preserved, so that a local override cannot remove oversight.
9. As an operator, I want to see reserved and spent amounts separately, so that I know whether waiting will free capacity.
10. As an auditor, I want a reproducible offline check, so that I can verify the installation without sending source away.

## Implementation Decisions

- Keep the reference audit's reusable behaviors independent of its original stack. Use the locked Node, pnpm and TypeScript workspace and the same validation in the CLI and CI. Preserve upstream attribution and licenses.
- Validate identifiers, versions, membership, declared Tasks, inheritance, bundles, dependency closure and vendored content against trusted provenance. Include supporting files. Reject missing or circular references even in unused bundles. A local digest detects drift relative to a trusted snapshot.
- Resolve inherited expertise before local bundles and explicit Skills, dependencies before dependents, once each in stable order. Require explicit Tasks. Resolve the selected Team with local digests. Reject shadowing, links, disabled mandatory reviewers and attempts to take their reserved Capabilities.
- Use the canonical strict schema for YAML and editor hints. Empty configuration selects version 1, fullstack-typescript, Team security, level 1, Claude Code and three unsuccessful attempts. Require secret references. Reject ambiguous, unknown and invalid settings without echoing credentials.
- Start with no grants. Intersect Role, Task, trusted policy and Autonomy Level. Apply the Security Profile independently. Unclassifiable paths require human review. Project changes cannot grant themselves Permissions.
- Reserve concurrency, time and configured usage before dispatch. Account once per Run in its starting UTC month. Explain hard limits versus estimates and temporarily reserved capacity. Preserve spending when attempts reset. Apply the security policy's distinct rules for refused, unknown and reported usage.

## Testing Decisions

Use the built CLI on disposable Teams and projects, following the registry and configuration fixtures. Inspect resolved output, exit status and absence of writes. Use Simulation with recorded usage for ledger behavior and the shared runtime for competing claims.

### Acceptance criteria

| Given or when | Observable result |
| --- | --- |
| Clean checkout with frozen dependencies | Lint, compilation, tests and CLI validation pass. All twelve bundled Agents can be inspected. |
| Two parents depend on the same Skill | Repeated inspection gives one copy in dependency order. Removing a dependency or altering its pinned support file stops resolution. |
| A project extends a disabled specialist | It can reuse the expertise without enabling that specialist or inheriting Tasks. Disabling a required reviewer fails. |
| Empty configuration versus a nested typo or raw credential | The first resolves to the documented defaults. The others fail safely. Editor validation describes the same supported fields. |
| One file changes authorization logic | The change needs human approval even when its Complexity is trivial and the profile is Sandbox. |
| Two Runs compete for the final slot | Only one starts. Replaying completion releases the reservation once. An outage consumes applicable usage without consuming an implementation attempt. |

## Out of Scope

Live credentials, project mutation, automatic Skill upgrades, a public marketplace and a separate GitHub user for each specialist.

## Further Notes

Baseline for every release. ADRs 0001–0003 and 0006–0008 explain ownership, composition and trust. The reference Team size describes the bundled distribution, not a required size for consumer projects.
