# GitHub integration · Claim work once and recover interrupted writes

## Problem Statement

A label can be forged, two Runners can observe it together, and GitHub can accept a write just before the response is lost. The owner needs to know who approved which words and whether the factory can recover without starting work twice.

## Solution

Install narrowly scoped GitHub Apps and pinned workflow entry points. Reconcile each Trigger against GitHub and durable project records before claiming, spending or publishing.

## User Stories

1. As an administrator, I want to review proposed resources and manual steps, so that I can preserve existing rules.
2. As an installer, I want a workflow pinned to a compatible runtime, so that an upstream change cannot silently alter behavior.
3. As a repository owner, I want distinct engineering and review Identities, so that the publisher cannot approve its own work.
4. As a maintainer, I want to know the exact user and any forwarding App, so that I can audit who authorized spending.
5. As a reporter, I want a new decision when the request changes, so that work follows the approved text.
6. As a planner, I want unreadable or abandoned dependencies to stay blocked, so that incomplete work cannot unlock a dependent.
7. As an operator, I want one claim under simultaneous deliveries, so that I pay for one implementation.
8. As a reviewer, I want checks tied to a commit and the trusted App, so that similarly named checks cannot substitute.
9. As a maintainer, I want recovery after a missed event, so that a broken Runner does not strand the Ticket.
10. As an administrator, I want redacted failures and retained user settings, so that I can diagnose and remove an installation safely.

## Implementation Decisions

- Provision only approved missing resources. Report mismatches and manual steps including ruleset activation, secret placement and required check sources. Keep existing settings and currently untracked remote resources under owner control.
- Pin the composite action by full commit. Verify the runtime, workflow and project formats before work. Separate trusted App environments from agent jobs. Refuse tokens broader than the intended repository, purpose or lifetime.
- Treat events as prompts to reconcile. Bind authorization to approved ticket text and a current writer. Apply ADR 0011 for explicit forwarding App IDs only. Neither factory App can authorize work. Human handback and ending a pause stay direct human decisions.
- Read all relevant pages, native dependencies and supported blocker text. Require completed prerequisites. Reconcile interrupted label changes from records. Labels, comments and a dispatch message alone confer no authority.
- Commit claims, ledger changes, audit and pending work together against the exact previous state revision per ADR 0009. On conflict reread and decide again. Recover expired claims, missed events and unfinished effects. Late results cannot take ownership back.
- Use stable operation identities, expected branch heads and exact tree comparisons. Read after ambiguous writes before retrying. Honor rate limits. Publish checks from the expected review App for the exact revision. Keep human-readable PR text separate from decisions.

## Testing Decisions

Use the shared runtime with the existing fake GitHub transport and disposable Git repositories. Observe requests, persisted state, visible resources and charges across restarts. Only authorized Certification can establish live permission and event behavior.

### Acceptance criteria

| Given or when | Observable result |
| --- | --- |
| An existing ruleset disagrees with the preview | The owner sees the discrepancy. No existing rule is weakened or deleted. |
| The pinned workflow drifts or the token covers two repositories | The affected operation stops before agent dispatch or publication. No key appears in output. |
| An issue form, unknown App or former writer sets the label | No claim. A permitted forwarding App for a current writer records both actors. A subsequent edit needs fresh approval. |
| A prerequisite on a later page is closed as not planned | The dependent remains blocked even if earlier prerequisites succeeded. |
| Two workers save against the same prior revision | One claim and reservation survive. The losing worker replans from current state. |
| GitHub creates the branch and PR but the receipt is lost | Recovery adopts matching work once. A foreign push stops publication. Stale checks cannot replace newer evidence. |

## Out of Scope

Shared credentials across unrelated owners, broad personal tokens for runtime work, granting agents permission to edit workflows and a dedicated coordination service.

## Further Notes

ADRs 0001, 0004, 0009, 0010 and 0011 apply. A shared App pair across selected projects still shares key exposure. Repository-scoped tokens do not eliminate that risk.
