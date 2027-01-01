# Runtime, distribution, and testing

The CLI and GitHub Actions runtime are undergoing [v0.1.0 Certification](certification.md). The [specification catalog](specs/README.md) separates the existing implementation from future release targets.

## Workspace

Use strict TypeScript, native ES modules, and Node.js LTS. Keep production dependencies small. Projects managed by the factory can use other languages. Use pnpm workspaces and Nx for boundaries, task ordering, caching, and affected tests. Create modules as working features need them.

| Location | Responsibility |
| --- | --- |
| `apps/cli` | Local commands and the [guide](installation.md#set-up-with-the-guide) for a person at a terminal |
| `apps/actions` | The stages that the workflow of a project runs |
| `packages/` | Core decisions, orchestration, registries, policy, configuration, installation, reporting, and shared contracts |
| `adapters/` | Git host, ticket tracker, execution, deployment, and observability integrations |
| `agents/`, `skills/`, `teams/` | Versioned specialist definitions and guidance |
| `presets/`, `templates/`, `schemas/` | Configuration defaults, generated files, and editor support |
| `tests/` | Shared fixtures, integration scenarios, and opt-in end-to-end exercises |
| `.github/workflows/` | Triggers, runner selection, and credential boundaries |

## Decide, then execute

Use [one runtime](adr/0008-shared-runtime.md) on demand from the CLI and GitHub Actions. The first installation requires no dedicated server, database, or queue. Define ports around external services. Start with GitHub for tickets and source control and Claude Code for execution.

Pure functions use discriminated unions to represent states and events. Given the same state, event, and policy, the planner returns the same execution plan. Treat model assessments as inputs. Trusted code checks authorization and current state before side effects, then records outcomes. Keep the initial state machine in TypeScript.

For example, if a review of commit A arrives after the branch advances to B, retain the evidence for A and leave B awaiting review. Duplicate deliveries must not repeat an operation. Test concurrent claims, stale ownership, and recovery after interruption, including a write that succeeds before its receipt is recorded.

## Store state on GitHub

| Evidence | Initial home |
| --- | --- |
| Configuration, agent definitions, and skill revisions | Versioned files and factory lockfile |
| The switch that stops the factory, and the planned ones for a part of its work | [Repository variables](adr/0014-switches-in-repository-variables.md) |
| Ticket state, dependencies, claims, and attempts | Issues, issue relationships, and [factory-managed records](adr/0009-state-on-a-git-reference.md) |
| Implementation and review history | Commits, branches, pull requests, and reviews |
| Run logs and temporary outputs | Actions logs and workflow artifacts |
| Release history | Releases and tags |
| Audit evidence | Structured records under the project's retention policy |

Keep persistence behind an adapter. A later provider can replace GitHub-backed coordination if needed.

## Validate configuration

Use Markdown with YAML frontmatter for AGENT.md, the SKILL.md convention for instructions, and team.yml for team composition. Resolve explicit agent inheritance and skill bundle dependencies, and reject cycles or missing references. Validate human-authored YAML and external inputs at runtime. Derive editor JSON Schema from the same canonical validation definition. The current project configuration uses Zod.

## Distribute compatible releases

Publish one installable npm CLI including its runtime, starting with [v1.0.0](specs/v1.0.0.md). Until then, the CLI runs from a checkout of the release. Keep internal workspace packages private initially. Use semantic versioning. Each release includes a [compatibility manifest](../compatibility.json) identifying the runtime version, the version of the interface with a project's workflow, the formats it reads and writes, and the skill revision. The commit that holds it identifies everything else.

Consumers own their configuration, approved customizations, and short workflow entry points. [Entry points](adr/0010-thin-entry-points.md) pin an action to a full commit SHA, and it builds the runtime from that same commit. Before anything else runs, `verify-runtime` compares the runtime with the project's lockfile, configuration and workflow. Load versioned agent and skill libraries from pinned Git revisions. Keep upgrades reviewable through the [installation process](installation.md#operate-and-maintain).

## Simulate and verify

Simulation reports complexity, risk, team selection, required reviewers, checks, human approvals, and projected transitions. Mock provider responses by default. A live assessment requires explicit authorization and still makes no project changes.

Use Vitest for unit, adapter contract, integration, fixture, security, failure injection, and regression tests. Normal CI uses deterministic fakes. Require explicit opt-in for live provider calls and remote end-to-end runs in disposable repositories.

The [v1.0.0 proposal](adr/0013-trusted-predecessor.md) uses the factory on its own repository alongside a separate reference project. Evaluate proposed changes with the previous trusted release, preserve human approval for protected changes, and maintain a manual recovery path independent of the factory.
