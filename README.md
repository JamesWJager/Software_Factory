# Software Factory

An open-source project for turning a request into reviewed code and a verified release in your own repository.

**Design stage.** This repository currently contains the agreed design and vocabulary. Installation and automation are still to come.

## How it will work

Each project will run its own factory using GitHub Issues, GitHub Apps, and GitHub Actions. Owners will supply their own credentials and choose how much work to automate. Claude Code will be the first execution provider.

Specialists will combine three sources of guidance:

- A pinned revision of [Matt Pocock’s skills](https://github.com/mattpocock/skills) for engineering practices, from planning through retrospective. Upgrades will be explicit. Redistributed upstream material will retain its copyright and MIT license notice.
- Factory skills for specialist work such as frontend engineering and database review.
- Project knowledge covering local conventions, architecture, business rules, and tests.

## Autonomy

Human review is the default. Owners explicitly enable further automation. Protected changes always require human approval.

| Level | Additional capability |
| --- | --- |
| 1 · Assisted | Prepare specifications and tickets |
| 2 · Implementing | Implement tickets and open pull requests |
| 3 · Collaborating | Review independently and return findings for rework |
| 4 · Autonomous development | Merge eligible pull requests |
| 5 · Autonomous delivery | Promote to staging and deploy to production |
| 6 · Self-healing | Roll back failed deployments, investigate incidents, and file corrective tickets |

## Design

- [Runtime, distribution, and testing](docs/architecture.md)
- [Shared runtime decision](docs/adr/0008-shared-runtime.md)
- [Engineering instructions](AGENTS.md)
- [Installation, upgrades, and removal](docs/installation.md)
- [Why setup shares one installation plan](docs/adr/0007-installation-plan.md)
- [Security profiles, permissions, and budgets](docs/security.md)
- [Why agents and privileged operations run separately](docs/adr/0006-agent-isolation.md)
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
