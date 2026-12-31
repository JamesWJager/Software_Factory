# How a project will use specialists

## Choose a team

During onboarding, an interactive wizard will use Matt Pocock’s `/wizard` and `/setup-matt-pocock-skills` guidance. It will inspect dependencies, frameworks, databases, tests, automation, project documentation, and existing agent instructions. The owner reviews the proposed team and configuration before enabling automation.

Projects can [customize the team](configuration.md#customize-the-team): add specialists under `.factory/agents/`, supply skills under `.factory/skills/`, extend built-in specialists, and disable ones they do not need. Required reviewers always stay. Project permissions and protected change rules apply to these extensions.

The default identity profile groups GitHub Apps by responsibility, such as engineering and review. Dedicated Apps per specialist remain a design option. The [current configuration](configuration.md#connect-the-github-apps) requires separate engineering and review Apps. Each run records the specialist separately so shared identities preserve attribution. Pull requests, reviews and answers to reviews [start with the name of the agent](ticket-lifecycle.md#pull-requests-and-checks) for the same reason.

## Assign work

The orchestrator applies project rules to determine eligibility. A planning agent can recommend a lead and collaborators from the eligible specialists. The orchestrator reassesses required expertise against the actual diff.

For example, a ticket about a slow React component may lead to a change in a NestJS query. The review must account for the backend change even if the ticket only mentioned the UI.

Use `/to-tickets` to split independently deliverable work and record dependencies. For tightly coupled work, one lead integrates contributions into a single pull request and owns rework. Review runs independently of implementation.

## Apply skills by task

A specialist reuses expertise across tasks. The following combinations illustrate the approach.

| Task | Example guidance for a NestJS specialist |
| --- | --- |
| Plan | Domain modeling and specification writing |
| Implement | NestJS, TypeScript, implementation, and test-driven development |
| Diagnose | NestJS and bug diagnosis |
| Review | NestJS, code review, and project architecture |

## Compose a specialist

The registry resolves two optional fields in `AGENT.md`:

- `extends` lists agents whose skills and capabilities the specialist inherits. A specialist can extend several.
- `bundles` lists groups from [skills/bundles.yml](../skills/bundles.yml). A bundle can name other bundles in `requires`.

For example, the Next.js specialist declares `extends: [react]` and adds its own capability. Inherited entries come first, then the specialist's bundles, then its individual `skills`. Each entry appears once, and skill dependencies load before the skills that need them. Tasks are never inherited, so each specialist declares its own. An agent must resolve to at least one skill.

Validation rejects missing references and cycles, including in unused bundles. Run `inspect <agent-id>` from the CLI to see the resolved result.

## Give an agent its instructions

[Each run](../packages/instructions/src/index.ts) gets one text, in this order.

1. The factory's own rules for the run and the task. Nothing after them can change them.
2. The guidance of the specialist, after that of the agents it extends.
3. The project's `AGENTS.md` and `CLAUDE.md` from its top folder, read from the trusted commit. Each can hold up to 100,000 characters.
4. The specialist's skills with their Markdown documents. A shipped specialist gets the ones that fit the task. A project's own specialist gets every skill the project gave it.

Where they disagree, the project decides over the specialist, and both decide over skills.

The ticket is not part of the instructions. It goes into the prompt as a quotation that its own words cannot end. Hidden comments and invisible characters are taken out, because nobody who approved the ticket could see them. Other ways to hide text exist, so the ticket stays untrusted.

Every text comes with a record: the ticket and the digest of the words that were approved, the commits of the project, the factory and the pinned skills, and each source with its origin, version and digest.

## Preserve useful knowledge

| Scope | What carries forward |
| --- | --- |
| Global | Reviewed, reusable engineering guidance and skill improvements |
| Project | Version-controlled conventions, decisions, and domain knowledge |
| Ticket | Implementation history, review findings, and rework instructions |
| Run | Temporary working context discarded at completion |

Private project information stays within the project. Changes to persistent guidance go through review. The factory may open tickets and propose pull requests to prevent recurring defects. Changes to its governing instructions, permissions, or safeguards require human approval.

## Evaluate results

Use GitHub infrastructure initially to record structured run metrics by specialist, task, skill versions, execution provider, and model. Track token consumption, first-pass approval, rework, review accuracy, and production regressions. Link findings to verified outcomes where available. A dashboard can follow once the data is useful.
