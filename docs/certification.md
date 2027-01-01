# Certify a release

This runbook covers the [certification checklist](roadmap.md#certification-checklist) for v0.1.0. It exercises GitHub and Claude in a disposable repository. Keep [live results](https://github.com/JamesWJager/Software_Factory/issues/32) grouped by tested revision. An automated [rehearsal](../apps/actions/src/certification.test.ts) follows the same path with stand-ins. It proves nothing about the real services.

## Authorize the run

A live run spends money and uses real credentials, so a person has to start it. Before anything else, write in the release's ticket:

- that you authorize live runs, and in which repository
- the most it may cost
- the factory commit under test

Nobody else can give this authorization, agents included.

## Prepare

1. Create an empty private repository that has nothing to do with your other work. Rulesets and environments need a GitHub plan that offers them for private repositories. Otherwise make it public.
2. Add a small TypeScript project with one test and a GitHub Actions workflow named `CI` that runs it for pull requests and pushes to the default branch.
3. Set a spending limit with your provider for the credential you will use. The factory only knows what the provider reports to it.
4. Create two GitHub Apps with the [permissions they need](configuration.md#connect-the-github-apps), and install both on this repository. You can [use Apps you already have](configuration.md#use-the-same-apps-for-several-projects) if they have those permissions, but a separate pair keeps a test of unproven code away from your other projects.
5. Build the factory with `pnpm install --frozen-lockfile && pnpm check`, from the commit under test. That commit has to be on GitHub, because the workflow loads it from there.
6. Preview the setup in the project. Then run the same command with `--approve <digest>`:

   ```sh
   node dist/apps/cli/src/main.js setup <project> --no-interactive \
     --autonomy-level 3 \
     --engineering-app-id <id> --review-app-id <id> \
     --provider-secret CLAUDE_API_KEY
   ```

7. Add `checks: { workflows: [CI] }` to `.factory/config.yml`, and run setup again. Commit and push the files.
8. [Provision GitHub](installation.md#provision-github) with `GITHUB_TOKEN` and `--repository <owner/name>`. Approve its digest and follow every manual step it lists except turning on the ruleset. Put the App keys into `factory-trusted` and the provider credential into `factory-agents`.
9. Run `doctor`. Leave the ruleset off until the last tickets, because it also holds back your own changes to `CI` and `.factory/config.yml` until you label each one.

## Demonstrate each check

Record an excerpt for each result, and the commit it is about. Take out names, keys and anything private.

| Check | Do | Expect |
| --- | --- | --- |
| Clean installation | Prepare as above, from a fresh clone | `doctor` exits with 0 |
| Guided setup and removal | In a second empty repository, run `pnpm guide <project>`. Stop it once and start it again. Then remove the factory with it, after the next row. Do this on Windows too | Its test on GitHub passes. It asks for nothing twice, and leaves no file of the factory behind |
| Guided first ticket and merge rule | In that repository, before the removal, let the guide start the ticket it suggests, and close the guide while an agent works. Start the guide again, choose the last step, and merge when it says so. Say yes to the rule. This runs a real agent | The label counts as yours without adding it again. The guide follows the same ticket. The rule is on, and the rest of it is as before |
| Guided update with the rule on | Before the removal and with the rule on, start the guide again, change a limit in step 1, and say yes to the label and the merge. Do this in a private and in a public repository | It opens one pull request with only the factory's files, labels it in your name once `CI` has passed, and merges it. The rule stays on |
| Repository discovery | `discover <project>` | It names TypeScript, the test command and the file of the `CI` workflow |
| Team and skill resolution | `team <project>` | It lists every agent with its skills and no error |
| GitHub App authentication | Start the workflow by hand | The `decide` job ends without an error |
| Real ticket implementation | Open a ticket with acceptance criteria and add `needs-triage`, then `ready-for-agent` | The ticket moves to `in-review` |
| PR creation with verification evidence | Read the pull request | It links the ticket and says what was checked |
| Independent review | Read the reviews and `Factory / review` | The review App reviewed the exact commit. The author is not among the reviewers |
| Genuine rework and fresh review | Use tickets that are easy to get half right, until a reviewer blocks one. If none does, let `CI` also fail on a repository variable. Set the variable once a pull request is ready, run `CI` again, and unset it when the rework starts | The same pull request gets another commit from its author, and every reviewer looks at that commit |
| Human approval and human merge | Turn on the ruleset. Use a ticket that changes a [protected file](security.md#profiles), such as `src/auth.ts`. Approve the pull request, comment on it, and merge | `Factory / merge-eligibility` asks for an approval and turns green after yours. Without the comment, that can take an hour |
| A pull request by a person | Leave the ruleset on. Open a pull request of your own, and add `skip-factory-review` while `CI` runs. Push another commit after it passed, and add the label again | `Factory / merge-eligibility` waits for `CI`, and then passes in your name. The new commit loses the label, with a comment, and gets a check of its own |
| Post-merge verification and ticket closure | Wait for `CI` on the default branch | The ticket closes with a comment that names the commit |
| Safe duplicate event handling | Run all jobs of a finished `decide` run again, and start the workflow by hand twice | No second pull request, review or comment |
| Unauthorized execution rejected | Open a ticket with only `needs-triage`. Edit another one after its approval and before its work starts | Nobody works on either. The second asks for a new approval or goes to `ready-for-human` |
| Credential isolation demonstrated | Push a branch with a workflow that asks for the environment `factory-trusted` | GitHub refuses the job. The `agent` jobs name only `factory-agents` |
| Budget controls exercised | Set `maxCostPerTicket` to a few cents, and approve a new ticket | Its first run stops at the limit. No second one starts, and the ticket goes to a human with what is used up |
| Failed run recovered | Cancel a workflow run while its `agent` job works, before you set a cost limit | The ticket returns to the queue, and another run finishes it |
| Repeatable installation | Run `setup` and `provision` again | Every file reads `unchanged`, and `provision` has nothing to create |
| Safe uninstall preserving existing resources | Turn the ruleset off. Run `uninstall`, approve its digest, and push the result | The lockfile and the workflow go, and new tickets start nothing. `.factory/config.yml` stays because you edited it, and so do your own files, tickets and pull requests |
| Independent developer completes setup from documentation | Ask somebody who has not seen the factory | They reach a green `doctor` without help |

Start with the row about a failed run. Nobody knows what a cancelled run used, so the factory charges it everything it was given. With a limit, that is all that the ticket, the week or the month had left. Without one, it counts as nothing, so the limit at your provider is what protects you here. Then set `maxCostPerTicket` and a [weekly or monthly limit](configuration.md#limit-spending) in `.factory/config.yml` to what you authorized.

[Audit records](security.md#audit-records) hold the evidence for most rows: who authorized and approved, what each run was given, what it cost, and what came of it.

## Check the installed policy

Record the configured [branch freshness setting](configuration.md#choose-whether-pull-requests-must-be-up-to-date) and actual ruleset. If testing strict updates, advance the base while two finished PRs wait. Confirm only one updates and that the new commit requires fresh reviews and any applicable approval. Record any manual rule change alongside the result. Do not credit a relaxed rule as proof of the strict path.

Before merging a removal, check for a ruleset that would keep requiring a check after its publisher is gone. During removal, compare the preview with the retained files and GitHub resources. Verify that a new Ticket starts no factory Run after removal takes effect. Record any manual steps needed to stop a retained workflow.

## Finish

1. Copy the results into the release's ticket. Say what failed, too. A failed check becomes a ticket of its own, and is repeated on the commit that fixes it.
2. Tick the [roadmap](roadmap.md#certification-checklist) only for what was demonstrated on the released commit.
3. Save the [audit records](security.md#audit-records) and every excerpt you need. Links die with the repository.
4. Delete the provider credential and remove both Apps from this repository. If no other project uses them, delete their keys and the Apps. Then delete the repository.

## Known differences from the rehearsal

The [live exercise](https://github.com/JamesWJager/Software_Factory/issues/32#issuecomment-8250973995) exposed differences that the rehearsal cannot settle. Record these observations for the candidate under test:

- which events arrive when an App labels a ticket or pushes a branch
- the user name and system of GitHub's machines, which the agent's sandbox depends on
- how GitHub reports an issue that a merged pull request closed
- what Claude Code answers when a limit or an outage ends a run
