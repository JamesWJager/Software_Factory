# Contributing

Read [AGENTS.md](AGENTS.md), the [code of conduct](CODE_OF_CONDUCT.md), and the [quick start](README.md#try-the-registry). Use the issue templates to discuss scope and acceptance criteria. Keep changes small. Link the ticket, run `pnpm check`, and include evidence and limits in the PR. Keep credentials and private fixtures out of submissions.

## Add a specialist

Follow the [React example](agents/react/AGENT.md). Give the folder and id the same unique lowercase slug. Declare the version, capabilities, tasks, and available skills. Reuse existing expertise with [`extends` and `bundles`](docs/agents.md#compose-a-specialist). Write concrete checks the specialist performs. Register it in the reference team, add a resolution test, and inspect the result from the CLI. Expertise never grants authority.

## Propose a skill

Describe scope, triggers, limitations, verification, references, provenance, dependencies and license. Use SKILL.md with a name and description in YAML frontmatter. Include one realistic success case and a failure case. The current registry accepts the pinned upstream bundle only. Propose additions for review before editing the [list of bundled skills](vendor/mattpocock/pinned-skills.json) or adding executable content. Preserve upstream licensing. Changes to governing behavior require human approval.
