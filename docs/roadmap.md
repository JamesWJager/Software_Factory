# Delivery roadmap

Use the [specification catalog](specs/README.md) to trace each phase to existing work and acceptance scenarios. Each phase builds on the preceding milestone. Individual tickets may run in parallel when their actual blockers clear. Record the revision, checks, results, and remaining risks at each exit. The first release targets autonomy level 3.

| Phase | Scope | Exit evidence |
| --- | --- | --- |
| 0 | [Reference audit](extraction-audit.md) | Reusable behavior and exclusions identified |
| 1 | [Workspace and quality gates](specs/foundation.md) | Clean install, lint, compilation and tests |
| 2 | [Registry](specs/foundation.md) | Inspect 12 specialists and reject invalid dependencies |
| 3 | [Project policies](specs/foundation.md) | Reject invalid configuration and explain permissions |
| 4 | [CLI onboarding](specs/installation-and-orchestration.md) | Preview, apply twice, diagnose and safely remove a fixture |
| 5 | [Simulation](specs/installation-and-orchestration.md) | Replay a ticket with no mutations or paid calls |
| 6 | [GitHub](specs/github-integration.md) | Verify scoped identity and reject stale or duplicate work |
| 7 | [Isolated Claude execution](specs/agent-execution.md) | Capture structured results with no repository write token |
| 8 | [Implementation](specs/agent-execution.md) | Open one evidenced PR for an eligible ticket |
| 9 | [Independent review](specs/review-and-certification.md) | Rework on the same PR and recheck the new revision |
| 10 · v0.1.0 | [Certification](spec.md) | Complete the checklist below |
| 11 · v0.2.0 | [Automatic merge](specs/v0.2.0.md) | Serialize merges, recover failed integration, upgrade a v0.1.0 project and stop work with a switch |
| 12 · v0.3.0 | [Prompt intake](specs/v0.3.0.md) | Convert one idea, submitted as an issue, to approved dependent tickets |
| 13 · v0.4.0 | [Provider choice](specs/v0.4.0.md) | Run the same contract against a second provider |
| 14 · v0.5.0 | [Staging](specs/v0.5.0.md) | Promote exactly the tested candidate |
| 15 · v0.6.0 | [Deployments](specs/v0.6.0.md) | Verify a deployment through a provider |
| 16 · v0.7.0 | [Recovery](specs/v0.7.0.md) | Demonstrate authorized rollback and unsafe rollback refusal |
| 17 · v0.8.0 | [Reporting](specs/v0.8.0.md) | Trace a regression to a reviewed prevention proposal |
| 18 · v1.0.0 | [Self-maintenance](specs/v1.0.0.md) | Demonstrate independent review by a trusted release and manual recovery |

## Certification checklist

[Issue #32](https://github.com/JamesWJager/Software_Factory/issues/32) tracks live attempts by revision. Check these boxes only against the released commit.

Use an unrelated disposable GitHub repository with explicit live-test authorization. Record redacted evidence for each result. The [runbook](certification.md) says how to demonstrate each one.

- [ ] Clean installation
- [ ] Repository discovery
- [ ] Team and skill resolution
- [ ] GitHub App authentication
- [ ] Real ticket implementation
- [ ] PR creation with verification evidence
- [ ] Independent review
- [ ] Genuine rework and fresh review
- [ ] Human approval and human merge
- [ ] Post-merge verification and ticket closure
- [ ] Safe duplicate event handling
- [ ] Unauthorized execution rejected
- [ ] Credential isolation demonstrated
- [ ] Budget controls exercised
- [ ] Failed run recovered
- [ ] Repeatable installation
- [ ] Safe uninstall preserving existing resources
- [ ] Independent developer completes setup from documentation
