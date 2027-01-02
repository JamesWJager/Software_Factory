# Software Factory

An open-source project for turning a request into reviewed code and a verified release in your own repository.

**Pre-alpha.** [Live certification is in progress](https://github.com/JamesWJager/Software_Factory/issues/32). A [guide in your terminal](docs/installation.md#set-up-with-the-guide) sets the factory up in your project or removes it, one step at a time. The commands behind it can also [preview and manage project files](docs/installation.md#preview-the-plan) and [provision GitHub settings](docs/installation.md#provision-github) from a script.

The installed workflow can [take an authorized ticket to a pull request](docs/ticket-lifecycle.md#from-a-ticket-to-a-pull-request). At level 3, independent agents [review the change](docs/ticket-lifecycle.md#reviews-by-agents) and return blocking findings for correction. A human merges. The factory [checks the merged revision before closing the ticket](docs/ticket-lifecycle.md#after-a-merge), records [audit evidence](docs/security.md#audit-records) and [pauses affected operations](docs/security.md#pauses) on repeated failures.

Read the [specifications from Foundation through v1.0.0](docs/specs/README.md) for existing work, release goals and acceptance criteria.

## Set it up in your project

You need Node.js 24, pnpm, Git and the GitHub CLI, signed in as an admin of your project's repository. If you use nvm, [switch to the right version](docs/installation.md#set-up-with-the-guide) first.

```sh
pnpm install --frozen-lockfile
pnpm guide ../my-project
```

The guide explains each step, opens the right pages on GitHub and asks before it changes anything. Read [what it does and what you need](docs/installation.md#set-up-with-the-guide).

## Try the registry

From the repository root with Node.js 24 and pnpm 10.28.2 installed, run the following.

```sh
pnpm install --frozen-lockfile
pnpm check
node dist/apps/cli/src/main.js list
node dist/apps/cli/src/main.js inspect react
```

Read the [v0.1.0 specification](docs/spec.md), [roadmap](docs/roadmap.md), [reference audit](docs/extraction-audit.md), and [contributor guide](CONTRIBUTING.md). Report vulnerabilities using the [security policy](SECURITY.md).

The bundled [Matt Pocock skills](https://github.com/mattpocock/skills/tree/558baad362af1352fb24c7998d758ba15ed8d581) retain their [MIT notice](vendor/mattpocock/LICENSE). Codex reads .agents/skills and Claude Code shares that directory through a symlink. Use a checkout with symlink support. Inspect [role permissions](docs/security.md#permissions-of-a-role) separately from specialist expertise.


## How it works

Each project runs its own factory using GitHub Issues, GitHub Apps and GitHub Actions. Owners supply their own credentials and choose how much work to automate. Claude Code is the first execution provider.

Specialists will combine three sources of guidance:

- A pinned revision of [Matt Pocock’s skills](https://github.com/mattpocock/skills) for engineering practices, from planning through retrospective. Upgrades will be explicit. Redistributed upstream material will retain its copyright and MIT license notice.
- Factory skills for specialist work such as frontend engineering and database review.
- Project knowledge covering local conventions, architecture, business rules, and tests.

## Autonomy

[Current configuration](docs/configuration.md) supports levels 1–4 and defaults to level 1. At level 4, the factory [shows the order](docs/ticket-lifecycle.md#the-order-of-merges) in which pull requests get merged, and merges them itself once the owner [allows that too](docs/configuration.md#let-the-factory-merge-by-itself). Levels 5 and 6 are planned. Owners explicitly enable further automation. Protected changes always require human approval.

| Level | Additional capability |
| --- | --- |
| 1 · Assisted | Prepare specifications and tickets |
| 2 · Implementing | Implement tickets and open pull requests |
| 3 · Collaborating | Review independently and return findings for rework |
| 4 · Autonomous development | Merge eligible pull requests |
| 5 · Autonomous delivery | Promote to staging and deploy to production |
| 6 · Self-healing | Roll back failed deployments, investigate incidents, and file corrective tickets |

## Design

- [Specifications and evidence by release](docs/specs/README.md)
- [Approval through named Apps](docs/adr/0011-approvals-through-named-apps.md)
- [Keeping one PR up to date at a time](docs/adr/0012-one-update-at-a-time.md)
- [Why an admin can let a pull request through with a label](docs/adr/0016-clearances.md)
- [Why the factory merges one pull request at a time, and only where the owner allows it](docs/adr/0017-one-merge-at-a-time.md)
- [Why an uninvolved agent may settle a dispute, and what stays with a person](docs/adr/0018-uninvolved-agent-settles-disputes.md)
- [Proposed self-maintenance decision](docs/adr/0013-trusted-predecessor.md)
- [Stop the factory and start it again](docs/delivery.md#stop-the-factory-and-start-it-again)
- [Why switches are repository variables](docs/adr/0014-switches-in-repository-variables.md)
- [Runtime, distribution, and testing](docs/architecture.md)
- [Shared runtime decision](docs/adr/0008-shared-runtime.md)
- [Thin workflow entry points decision](docs/adr/0010-thin-entry-points.md)
- [State on a Git reference decision](docs/adr/0009-state-on-a-git-reference.md)
- [Engineering instructions](AGENTS.md)
- [Installation, upgrades, and removal](docs/installation.md)
- [Why setup shares one installation plan](docs/adr/0007-installation-plan.md)
- [Why one guide walks a person through all of it](docs/adr/0015-guided-setup.md)
- [Security profiles, permissions, and budgets](docs/security.md)
- [Why agents and privileged operations run separately](docs/adr/0006-agent-isolation.md)
- [Certify a release in a disposable repository](docs/certification.md)
- [Delivery and incident recovery](docs/delivery.md)
- [Release candidate and artifact identity](docs/adr/0005-release-candidates.md)
- [Ticket lifecycle and review policy](docs/ticket-lifecycle.md)
- [How the factory enforces review decisions](docs/adr/0004-review-enforcement.md)
- [Specialists, routing, and learning](docs/agents.md)
- [Why specialists share skills](docs/adr/0003-compose-specialists.md)
- [Glossary](GLOSSARY.md)
- [Repository ownership and GitHub integration](docs/adr/0001-repository-owned-factory.md)
- [Agent identity and execution](docs/adr/0002-portable-agents.md)
- [MIT license](LICENSE)

## Configuration and discovery

- [Project configuration](docs/configuration.md): validate YAML and generate the editor schema.
- [Security profiles and permissions](docs/security.md): explain what a configuration allows.
- [Simulation](docs/simulation.md): follow a ticket through the factory without running any agent.
- [Repository discovery](docs/discovery.md): inspect technology and CI evidence without executing project code.

The registry checks bundled skill files against the local
[vendor provenance manifest](vendor/mattpocock/provenance.json). This records the
snapshot at the existing pinned revision, including SHA-256 digests of supporting
files. It detects local drift without contacting the upstream repository. Trust
the manifest and the [list of bundled skills](vendor/mattpocock/pinned-skills.json)
from the reviewed factory revision; it is not an upstream signature. A future
explicit skill upgrade must update the recorded snapshot along with that list.
Existing vendored skills remain unchanged.
