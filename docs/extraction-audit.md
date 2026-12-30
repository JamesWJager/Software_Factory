# Phase 0 · Reference implementation audit

Read-only source review of an existing installation. Findings describe behaviors to reimplement. No private source, deployment settings, ticket data, or credentials are included. This review did not run the reference pipeline.

| Observed pattern | Standalone treatment | Evidence to require |
| --- | --- | --- |
| Scheduling recomputes from current work | Reconcile snapshots on events and periodic wakeups | Replaying a missed event claims one ticket once |
| A durable ticket record survives disposable runners | Check actor, claim, revision and attempt history before settling | A late result cannot overwrite a newer owner |
| Implementation and rework share a failure count | Count a rejected attempt once and distinguish service outages | A duplicate failure never exhausts retries |
| Provider execution emits a report and local changes | Separate Claude invocation from repository side effects | Invalid output fails without publication |
| Handover inspects commits outside the agent workspace | Validate history and paths without executing artifacts | Wrong base, symlinks and workflow edits are rejected |
| Cold review and approval decisions refer to a revision | Select specialists from the diff and reevaluate on push | Approval for A cannot cover B |
| Serial integration and staged release | Start with human merge and development checks. Defer promotion | Broken integration keeps the ticket open |
| Project-specific build, database, and deployment steps | Keep these in optional adapters or consumer configuration | An unrelated fixture runs without the reference stack |

Keep the existing installation independent until a disposable repository passes certification. Reassess any proposed source transfer separately with the owner's permission.
