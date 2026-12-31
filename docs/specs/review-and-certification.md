# Review and certification · Prove a human merge worked

## Problem Statement

A pull request can pass a general review while touching a database or authorization rule nobody expected. An approval can outlive the code it covered. Even a clean merge can break development.

## Solution

Select reviewers from the actual change, send Blocking Findings back to the lead and show a human what is safe to merge. Verify the result on development before closing the Ticket. Demonstrate the entire path in an unrelated project.

## User Stories

1. As a maintainer, I want deterministic checks before paid review, so that a known failure goes directly to correction.
2. As a lead, I want independent specialists selected from the diff, so that unplanned backend work receives coverage.
3. As a reviewer, I want findings tied to evidence and a revision, so that the lead can reproduce the defect.
4. As an author, I want one place to correct or dispute each finding, so that the review history survives Rework.
5. As a human approver, I want missing expertise and skipped checks made explicit, so that I know why the change needs my judgment.
6. As an operator, I want bounded attempts and separate outage handling, so that a disagreement cannot run forever.
7. As a maintainer, I want the choice to keep PRs current, so that I can weigh integration risk against repeated reviews.
8. As a reporter, I want closure only after Development Verification, so that a broken merge stays visible.
9. As a team lead, I want one repair record for related failures, so that several broken merges do not flood the backlog.
10. As an owner, I want a targeted pause with attributable recovery, so that unaffected work can continue.
11. As a release maintainer, I want a repeatable live exercise, so that I can distinguish rehearsal from real integration.
12. As a first-time installer, I want a documented path to healthy setup, so that I can succeed without the author's help.

## Implementation Decisions

- At level 3 require independent general and mandatory coverage after project checks. Apply the lifecycle's actual-diff rules for specialist, security, architecture and QA review. Exclude contributors, deduplicate assignments and surface uncovered expertise to a human.
- Require severity, location, failure, evidence and expected behavior. Critical and major findings block. Keep minor and advisory feedback nonblocking in the MVP. Enforce decisions through the trusted check. Comments preserve discussion.
- Return failures to the lead in a fresh Run on the same PR. Require correction or a reasoned dispute. On an unchanged dispute ask the affected reviewers again. A changed commit or newly approved ticket text invalidates reviews. Escalate exhausted attempts, persistent outages and unresolved disagreements.
- Use the current lifecycle's human gates and optional serialized branch updates. An update invalidates revision evidence. Respect update and conflict limits. No MVP Run merges a PR.
- Observe the actual merge, even an early human one. Require Development Verification under the lifecycle's exact-tree and later-repair rules. On failure retain evidence, keep the original open, group repairs by failing checks and apply the configured Circuit Breaker. Honor manual closure.
- Record actors, inputs, cost, decisions and pause recovery without raw conversations or secrets. Preserve evidence outside disposable resources before teardown. Require explicit human authorization covering target, revision and spending for live Certification.

## Testing Decisions

Use the existing end-to-end rehearsal with fake services and real disposable Git state. Inspect reviews, checks, PR continuity, ticket state and audit evidence. Use the release runbook separately for all eighteen live checks.

### Acceptance criteria

| Given or when | Observable result |
| --- | --- |
| A frontend request changes authentication and the lead is the only expert | Independent coverage expands. The lead cannot review its own work. A human sees missing expertise and protected approval requirements. |
| A major finding on A leads to B | One PR remains. A late approval for A has no effect. B receives fresh checks and reviews. |
| A check fails after approval or a dispute reaches its limit | Eligibility is withdrawn. The lead receives actionable evidence or the Ticket goes to a human. |
| Two finished PRs fall behind with updates enabled | One updates at a time. New commits require fresh evidence. Exhausted update allowance requests manual help. |
| A merge fails and its event repeats | The Ticket stays open with one repair path. A later passing commit lacking the original change cannot close it. |
| An unauthorized actor closes a pause issue | The pause remains. A verified writer can end it with an auditable decision. |
| Rehearsal passes or live evidence spans different revisions | Certification remains incomplete until all required results are attributable to the release revision. |

## Out of Scope

Automatic merge, waiving failed deterministic checks through Adjudication, production deployment and certifying against a real customer project.

## Further Notes

ADRs 0004, 0006 and 0009 apply. The release checklist and runbook define live proof. A closed implementation issue alone supplies none.
