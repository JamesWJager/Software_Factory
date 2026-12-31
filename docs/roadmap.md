# Delivery roadmap

Each phase builds on the preceding milestone. Individual tickets may run in parallel when their actual blockers clear. Record the revision, checks, results, and remaining risks at each exit. The first release targets autonomy level 3.

| Phase | Scope | Exit evidence |
| --- | --- | --- |
| 0 | [Reference audit](extraction-audit.md) | Reusable behavior and exclusions identified |
| 1 | Workspace and quality gates | Clean install, lint, compilation and tests |
| 2 | Registry | Inspect 12 specialists and reject invalid dependencies |
| 3 | Project policies | Reject invalid configuration and explain permissions |
| 4 | CLI onboarding | Preview, apply twice, diagnose and safely remove a fixture |
| 5 | Simulation | Replay a ticket with no mutations or paid calls |
| 6 | GitHub | Verify scoped identity and reject stale or duplicate work |
| 7 | Isolated Claude execution | Capture structured results with no repository write token |
| 8 | Implementation | Open one evidenced PR for an eligible ticket |
| 9 | Independent review | Rework on the same PR and recheck the new revision |
| 10 · v0.1.0 | Certification | Complete the checklist below |
| 11 · v0.2.0 | Automatic merge | Serialize merges and recover failed integration |
| 12 · v0.3.0 | Prompt intake | Convert one prompt to approved dependent tickets |
| 13 · v0.4.0 | Provider choice | Run the same contract against a second provider |
| 14 · v0.5.0 | Staging | Promote exactly the tested candidate |
| 15 · v0.6.0 | Deployments | Verify a deployment through a provider |
| 16 · v0.7.0 | Recovery | Demonstrate authorized rollback and unsafe rollback refusal |
| 17 · v0.8.0 | Reporting | Trace a regression to a reviewed prevention proposal |
| 18 · v1.0.0 | Self-maintenance | Demonstrate independent review by a trusted release and manual recovery |

## Certification checklist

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
