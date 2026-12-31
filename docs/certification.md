# Certify a release

This runbook covers the [certification checklist](roadmap.md#certification-checklist) for v0.1.0. It runs the factory against GitHub and Claude for the first time, in a repository you can throw away. An automated [rehearsal](../apps/actions/src/certification.test.ts) follows the same path with stand-ins. It proves nothing about the real services.

## Authorize the run

A live run spends money and uses real credentials, so a person has to start it. Before anything else, write in the release's ticket:

- that you authorize live runs, and in which repository
- the most it may cost
- the factory commit under test

Nobody else can give this authorization, agents included.

## Prepare

1. Create an empty private repository that has nothing to do with your other work. Rulesets and environments need a GitHub plan that offers them for private repositories. Otherwise make it public.
2. Add a small TypeScript project with one test and a GitHub Actions workflow named `CI` that runs it for pull requests and pushes to the default branch.
3. Create two GitHub Apps with the [permissions they need](configuration.md#connect-the-github-apps), and install both on this repository only.
4. Build the factory with `pnpm install --frozen-lockfile && pnpm check`, from the commit under test. That commit has to be on GitHub, because the workflow loads it from there.
5. Preview the setup in the project, then approve its digest:

   ```sh
   node dist/apps/cli/src/main.js setup <project> --autonomy-level 3 \
     --engineering-app-id <id> --review-app-id <id> \
     --provider-secret CLAUDE_API_KEY
   ```

6. Add `checks: { workflows: [CI] }` to `.factory/config.yml`, and run setup again. Commit and push the files.
7. Run `provision`, approve its digest, and follow every manual step it lists. Put the App keys into `factory-trusted` and the provider credential into `factory-agents`.
8. Run `doctor`, and turn on the ruleset.

## Demonstrate each check

Record a link or an excerpt for each result, and the commit it is about. Take out names, keys and anything private.

| Check | Do | Expect |
| --- | --- | --- |
| Clean installation | Prepare as above, from a fresh clone | `doctor` exits with 0 |
| Repository discovery | `discover <project>` | It names TypeScript, the test command and the file of the `CI` workflow |
| Team and skill resolution | `team <project>` | It lists every agent with its skills and no error |
| GitHub App authentication | Start the workflow by hand | The `decide` job ends without an error |
| Real ticket implementation | Open a ticket with acceptance criteria and add `needs-triage`, then `ready-for-agent` | The ticket moves to `in-review` |
| PR creation with verification evidence | Read the pull request | It links the ticket and says what was checked |
| Independent review | Read the reviews and `Factory / review` | The review App reviewed the exact commit. The author is not among the reviewers |
| Genuine rework and fresh review | Give `CI` a rule that the ticket does not mention, such as a naming convention | The same pull request gets a second commit, and new reviews of it |
| Human approval and human merge | Use a ticket that changes a [protected file](security.md#profiles), such as one about signing in | `Factory / merge-eligibility` asks for an approval, turns green after yours, and you merge |
| Post-merge verification and ticket closure | Wait for `CI` on the default branch | The ticket closes with a comment that names the commit |
| Safe duplicate event handling | Run all jobs of a finished `decide` run again, and start the workflow by hand twice | No second pull request, review or comment |
| Unauthorized execution rejected | Open a ticket with only `needs-triage`. Then edit an approved ticket before its work starts | Neither is worked on. The second goes to `ready-for-human` |
| Credential isolation demonstrated | Push a branch with a workflow that asks for the environment `factory-trusted` | GitHub refuses the job. The `agent` jobs name only `factory-agents` |
| Budget controls exercised | Lower `maxCostPerTicket` below what a ticket has used, and hand it back | No run starts, and the ticket says what is used up |
| Failed run recovered | Cancel an `agent` job while it works, before you set any cost limit | The ticket returns to the queue, and another run finishes it |
| Repeatable installation | Run `setup` and `provision` again | Every file reads `unchanged`, and `provision` has nothing to create |
| Safe uninstall preserving existing resources | Edit one factory file, then `uninstall` | The other files go. The edited one, your own files, tickets and pull requests stay |
| Independent developer completes setup from documentation | Ask somebody who has not seen the factory | They reach a green `doctor` without help |

Start with the row about a failed run. Nobody knows what a cancelled run used, so the factory charges it everything it was given. With a limit, that is all the ticket or the month had left. Then set `maxCostPerTicket` and `maxMonthlyAiCost` in `.factory/config.yml` to what you authorized, and limit spending with your provider as well.

[Audit records](security.md#audit-records) hold the evidence for most rows: who authorized and approved, what each run was given, what it cost, and what came of it.

## Finish

1. Copy the results into the release's ticket. Say what failed, too. A failed check becomes a ticket of its own, and is repeated on the commit that fixes it.
2. Tick the [roadmap](roadmap.md#certification-checklist) only for what was demonstrated on the released commit.
3. Delete the Apps' keys and the provider credential, uninstall both Apps, and delete the repository.

## Known differences from the rehearsal

These rest on GitHub's documentation or on observation, and need a closer look during the first live run:

- which events arrive when an App labels a ticket or pushes a branch
- the user name and system of GitHub's machines, which the agent's sandbox depends on
- how GitHub reports an issue that a merged pull request closed
- what Claude Code answers when a limit or an outage ends a run
