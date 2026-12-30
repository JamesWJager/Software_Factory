# Installation, upgrades, and removal

Design proposal. The CLI and setup skill are planned. Command and package names are provisional.

## Choose an entry point

Start with one CLI command, supply configuration for non-interactive use, or invoke `/setup-software-factory` in a coding agent. The setup skill interviews the owner and invokes the same [installation operations](adr/0007-installation-plan.md) as the CLI. All paths support a dry run and produce equivalent validated configuration for the same choices.

| Project | Starting point |
| --- | --- |
| New | Establish engineering conventions and factory infrastructure. |
| Existing | Assess compatibility and identify resources to preserve before changing anything. |
| Existing factory | Inventory the installation and preview adoption, migration, or upgrade. |

## Discover and plan

Inspect manifests, frameworks, databases, test commands, documentation, existing agent guidance, CI, deployment configuration, and safeguards. Offer an optional AI assessment of architecture and gaps. Obtain explicit authorization before sending repository contents to a provider. Present the proposed team, configuration, and documentation needs for review.

Keep the minimal project configuration in `.factory/config.yml` and exact revisions in `.factory/factory.lock`. Projects can add local `agents/`, `skills/`, `policies/`, and `environments/` under `.factory/`. Keep secret values out of these files.

## Resolve skills and teams

Install selected [Matt Pocock skills](https://github.com/mattpocock/skills) and their dependencies automatically at pinned revisions. Preserve attribution, detect duplicate installations, and allow additional libraries. The following bundles match [skills/bundles.yml](../skills/bundles.yml), which is authoritative. Check availability at the selected upstream revision, including the in-progress factory design skill.

| Bundle | Skills |
| --- | --- |
| Planning | grill-with-docs, grilling, domain-modeling, to-spec |
| Tickets | to-tickets, triage |
| Implementation | implement, tdd, diagnosing-bugs |
| Review | code-review, codebase-design, pr |
| Improvement | retro, improve-codebase-architecture |
| Setup | wizard, setup-matt-pocock-skills |
| Factory design | software-factory |

Build specialist skills for engineering, databases, infrastructure, testing, and factory operations. Each SKILL.md describes scope, practices, failure modes, verification, and authoritative references. Review third-party skills before use.

A versioned Git repository can publish a team definition with agents, skills, and proposed policies. Preview permissions, validate dependencies, and require explicit trust approval before installing. Project protections still apply. Initial distribution requires no central marketplace.

## Apply and verify

Preview file changes, GitHub App registration manifests, labels, environments, variables, branch rules, required checks, workflows, templates, and schedules. Preserve existing resources, obtain approval before applying changes, guide manual GitHub steps, and verify the result. Rerunning an interrupted installation should complete outstanding steps without duplicating resources.

Run non-destructive diagnostics for configuration, skill and agent resolution, authentication, permissions, provider connectivity, and branch compatibility. Offer optional certification with a disposable ticket, isolated implementation, test PR, independent review, and verified cleanup. Certification never deploys to production. Activation requires owner confirmation.

## Operate and maintain

The planned CLI covers setup, diagnostics, upgrades, removal, agent and skill management, team import, configuration validation and explanation, status, pause, resume, execution, retries, audit, usage, and incidents. Provide JSON output for automation where appropriate. Start with GitHub Issues, PRs, Actions summaries, and CLI reports. Preserve structured reporting data for a later dashboard.

Offer updates through pull requests with release notes, compatibility results, migration previews, and rollback instructions. Keep installed behavior pinned until the update is approved and applied.

Maintain an installation manifest of owned resources and original settings. Preview removal, restore prior settings where safe, flag conflicting user edits, and preserve historical issues and PRs. Remove only factory-owned resources unless the owner explicitly directs otherwise.
