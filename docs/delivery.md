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

Recheck applicable controls immediately before consequential operations. Pausing forward deployments leaves investigation, development, review, and separately authorized automatic rollback available. Turning off the master switch blocks both forward deployments and automatic rollback. Neither switch grants authority on its own. A disabled mandatory review blocks progression.

| Control | Operation governed |
| --- | --- |
| `FACTORY_ENABLED` | Master automation switch |
| `IMPLEMENTATION_ENABLED` | Starting implementation work |
| `REVIEW_ENABLED` | Automated reviews |
| `MERGE_ENABLED` | Automatic merges |
| `DEPLOYMENT_ENABLED` | Forward deployments |
| `AUTO_ROLLBACK_ENABLED` | Automatic application rollback |
| `TICKET_CREATION_ENABLED` | Automated ticket creation |
