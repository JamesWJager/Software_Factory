# Simulate a ticket

Run `node dist/apps/cli/src/main.js simulate <ticket.json> [project]` to see how the factory would handle a ticket. The project must have a `.factory/config.yml`. The command prints JSON, writes nothing, starts nothing and makes no network calls.

```json
{
  "number": 7,
  "title": "Show the empty state",
  "body": "Change `src/list.tsx`.\n\n## Acceptance criteria\n- [ ] An empty list says so",
  "author": "reporter",
  "authorizedBy": "owner"
}
```

Leave out `authorizedBy` to see an unauthorized ticket stop. Add `blockedBy: [3]` for open prerequisites.

The real rules decide everything: [routing](ticket-lifecycle.md#scope-and-scheduling), [budgets](security.md#budgets-and-circuit-breakers) and [state changes](ticket-lifecycle.md#how-an-event-moves-a-ticket). The providers are fake, and so are the people: approvals and the merge always happen. The report covers the team, reviewers, checks, limits of the first run, each transition with its plan, what people have to do, and where the ticket ends up. Reviewers are a projection. The actual change decides who has to review it. `uncoveredExpertise` lists what nobody else on the team can review.

From [autonomy level 4](configuration.md#see-the-order-of-merges), `merging` names what automatic merging needs: the target branch, the access, the branch rule and the switches. `deployments` lists workflows that a merge can start and that look like a deployment, and `unreadable` those that the command could not read. `isAllowed` says whether [the project lets the factory merge](configuration.md#let-the-factory-merge-by-itself). If it does not, the report lists the merge among the things that people do.

## Try a harder path

The fake providers succeed unless a scenario says otherwise. Pass one with `--scenario <file>`:

```json
{
  "runs": ["infrastructure-failure", "rejected"],
  "reviews": ["changes-requested"],
  "verification": "failed",
  "usage": { "implementation": { "aiCost": 2 }, "review": { "aiCost": 0.5 } }
}
```

Each list is used in order. Once it runs out, the rest succeed. `usage` is charged to every run of that kind, which shows whether the project's budgets are enough. Without it, `usageSimulated` is `false` and the reported costs mean nothing.

## Use an assessment

Pass a recorded model assessment with `--assessment <file>`. The rules still apply to it, and `assessment` in the report reads `rules` when it was not usable.

`--live` asks a provider instead. It needs `--authorize <ticket>` with the ticket's own number, because the call can cost money and sends the ticket to the provider. A ticket that is blocked, unclear or unauthorized is never sent. This version includes no provider, so the command stops there.
