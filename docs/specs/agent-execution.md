# Agent execution · Turn an authorized Ticket into one evidenced pull request

## Problem Statement

A Lead Agent needs to run code it cannot trust. The maintainer needs a reviewable change without exposing repository credentials or letting a persuasive report substitute for validated work.

## Solution

Give a specialist a bounded Run on a disposable copy. A separate trusted job validates the result against the original request and publishes only the verified tree.

## User Stories

1. As a planner, I want one accountable lead for tightly coupled changes, so that feedback reaches the right specialist.
2. As a maintainer, I want instructions selected for the Task, so that unrelated guidance does not steer the Run.
3. As a reviewer, I want the origin and digest of each instruction, so that I can reproduce the context of a change.
4. As a security owner, I want ticket text isolated from governing rules, so that the reporter cannot grant Permissions.
5. As an operator, I want a disposable workspace and enforced deadline, so that a failed process cannot occupy capacity indefinitely.
6. As a developer, I want a deterministic fake Execution Provider, so that I can reproduce failures without paid calls.
7. As an owner, I want only the provider credential available during execution, so that a hostile build cannot publish to GitHub.
8. As a reviewer, I want a validated change linked to its Ticket, so that I can compare the claimed work with the actual diff.
9. As a contributor, I want an explanation when output is rejected, so that I can distinguish a bad change from an outage.
10. As an operator, I want publication that can resume independently, so that a lost response does not cost another model call.

## Implementation Decisions

- At level 2 or higher require a current authorized claim. Bind the request to the repository, base, Run, Task, lead, approved words, guidance digests, provider and limits. Carry its trusted digest separately.
- Factory rules take precedence. Trusted project instructions outrank specialist guidance, which outranks Skills. Resolve inherited guidance and task-appropriate pinned Skills. Quote untrusted input separately and record provenance without persisting transcripts.
- Use the common provider contract for fakes and Claude Code. Start fresh without GitHub credentials, checkout credentials or a remote. Disable automatic project-supplied configuration and hooks. Bound time, stop child processes and discard the workspace. Report actual or estimated use and uncertainty.
- Separate unavailable infrastructure from invalid work. A refused first request has different cost evidence from a killed Run of unknown usage. Enforce the configured limits and hand repeated failures to a human.
- Inspect reports and Git data independently without executing outputs. Require the requested identity, base, allowed paths, size, consistent report and exactly one direct commit for a completed implementation. Reject workflow edits, links, submodules and unexpected artifacts. Surface Protected Changes separately.
- Recheck ownership and expected head before trusted publication. Attribute the Run and Agent, link the Ticket without closing it, give the rationale and verification limits, and preserve the validated tree. Treat summaries as untrusted display text.

## Testing Decisions

Drive the Actions stages through the existing certification rehearsal with fake provider and GitHub responses. Use a disposable local Git checkout to check actual published content. Exercise the Claude Code adapter with a controlled process at its service boundary.

### Acceptance criteria

| Given or when | Observable result |
| --- | --- |
| A ticket embeds commands or a proposed rule change | The effective request retains trusted policy. No extra authority or secret reaches the process. |
| The Runner contains a write token or authenticated remote | Execution refuses the unsafe context before invoking the provider. |
| The provider times out, crashes or refuses its first request | The Run ends with classified evidence. Retry and charging follow the distinct recorded outcomes. |
| A report cites another Run, a second commit, a symlink or a changed workflow | Nothing is published. The rejection states why without executing the artifact. |
| A valid protected edit is returned | One linked PR matches the verified tree and identifies its author. The Ticket remains open and approval remains necessary. |
| Publication stops after the branch moves | Reconciliation completes the same PR without invoking the provider again. |

## Out of Scope

Giving an Agent a GitHub write token, authorizing deployment, treating a sandbox as complete network isolation or relying on self-reported tests for merge eligibility.

## Further Notes

ADRs 0002, 0003 and 0006 apply. Preserve the documented limits of shared artifact storage and provider-reported usage when evaluating new Execution Providers.
