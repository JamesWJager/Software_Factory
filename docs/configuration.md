# Project configuration (v0.1.0)

Use `.factory/config.yml` in a consumer project. The smallest valid document is
`{}`. Defaults are version 1, the bundled fullstack-typescript team, team security
profile, assisted autonomy (level 1), Claude Code, and three unsuccessful attempts.
The MVP supports levels 1–3 only; all merges remain human operations. Configuration
validation does not grant any permissions or activate automation.

Editor schema: [project-config.schema.json](../schemas/project-config.schema.json).
Regenerate it with `pnpm build` then
`node dist/apps/cli/src/main.js config-schema > schemas/project-config.schema.json`.
Use `node dist/apps/cli/src/main.js config-validate [path]` to validate a file.

Example (explicit choices, not default caps):

```yaml
version: 1
team: fullstack-typescript
securityProfile: team
autonomyLevel: 3
execution:
  provider: claude-code
  model: claude-sonnet
budgets:
  maxAttempts: 3
  maxConcurrentImplementers: 2
  maxConcurrentReviewers: 3
  maxRuntimeSeconds: 600
  maxTokensPerTicket: 10000
  maxCostPerTicket: 5
credentials:
  providerSecret: CLAUDE_API_KEY
  appPrivateKeySecret: FACTORY_APP_KEY
```

Other optional budget fields: `maxDisagreementRounds`, `maxGeneratedTickets`,
`maxRequestsPerTicket`, `maxMonthlyAiCost`, and `maxMonthlyInfrastructureCost`.
Counts and durations are positive integers; costs are positive numbers.
Omitted optional caps do not imply authorization or unlimited spending. Budget
enforcement is a separate future task. No universal cost limits are imposed.

Use `node dist/apps/cli/src/main.js permissions [path]` to see the operations each
role receives and the categories of change that need human approval. The
[security policy](security.md) describes both. The command explains the file it is
given; it does not verify that the file comes from a trusted revision.

Credential fields accept only uppercase GitHub Actions secret names, never values.
The schema rejects unknown fields even inside nested sections and recognizable
credential formats; arbitrary strings disguised as identifiers cannot reliably be
identified as secrets. Do not put actual credentials in any configuration field.
Team and model names are lowercase slugs. Team existence, overrides and policy
resolution are separate tasks.
