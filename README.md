# Software Factory

An open-source project for turning a request into reviewed code and a verified release in your own repository.

**Pre-alpha.** The local CLI validates and inspects the bundled team, and can [preview, write, diagnose and remove](docs/installation.md#preview-the-plan) a project's factory files. It can also [create the GitHub settings](docs/installation.md#provision-github) a project needs, with your token and after your approval. No other command contacts a network. On GitHub, the workflow it writes can [take an approved ticket to a pull request](docs/ticket-lifecycle.md#from-a-ticket-to-a-pull-request). That path is tested with stand-ins for GitHub and the model, and has not run against the real services yet. From autonomy level 3, [other agents review it](docs/ticket-lifecycle.md#reviews-by-agents) and return it for [corrections](docs/ticket-lifecycle.md#corrections-after-a-review). A check says [when a human can merge](docs/ticket-lifecycle.md#before-a-merge). After the merge it [closes the ticket once the checks pass](docs/ticket-lifecycle.md#after-a-merge). It [records each step](docs/security.md#audit-records) and [pauses](docs/security.md#pauses) work that keeps failing until a person resumes it.

## Try the registry

From the repository root with Node.js 24 and pnpm 10.28.2 installed, run the following.

```sh
pnpm install --frozen-lockfile
pnpm check
node dist/apps/cli/src/main.js list
node dist/apps/cli/src/main.js inspect react
```

Read the [product specification](docs/spec.md), [roadmap](docs/roadmap.md), [reference audit](docs/extraction-audit.md), and [contributor guide](CONTRIBUTING.md). Report vulnerabilities using the [security policy](SECURITY.md).

The bundled [Matt Pocock skills](https://github.com/mattpocock/skills/tree/558baad362af1352fb24c7998d758ba15ed8d581) retain their [MIT notice](vendor/mattpocock/LICENSE). Codex reads .agents/skills and Claude Code shares that directory through a symlink. Use a checkout with symlink support. The team lists available guidance. Task-specific permissions are future runtime features.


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
- [Thin workflow entry points decision](docs/adr/0010-thin-entry-points.md)
- [State on a Git reference decision](docs/adr/0009-state-on-a-git-reference.md)
- [Engineering instructions](AGENTS.md)
- [Installation, upgrades, and removal](docs/installation.md)
- [Why setup shares one installation plan](docs/adr/0007-installation-plan.md)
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
the manifest and lock from the reviewed factory revision; it is not an upstream
signature. A future explicit skill upgrade must update the recorded snapshot
along with the lock. Existing vendored skills remain unchanged.
