# Installation and orchestration · Preview an entire ticket offline

## Problem Statement

An owner adopting the factory cannot safely try it if discovery runs arbitrary scripts, setup overwrites existing conventions or a trial spends money. They also need to see where a ticket will stop.

## Solution

Show evidence for the detected stack, propose one reversible Installation Plan and simulate an authorized or blocked Ticket with the same decisions the hosted workflow uses.

## User Stories

1. As a new owner, I want starter guidance only for a new project, so that setup leaves established conventions intact.
2. As a monorepo maintainer, I want technology and CI evidence by project, so that I can correct incomplete detection.
3. As an adopter, I want a preview of conflicts and ownership, so that I can decide what to entrust to the factory.
4. As a platform engineer, I want the same plan for scripted and interactive choices, so that I can reproduce an approved installation.
5. As an operator, I want approval tied to an exact preview, so that changed files cannot be overwritten by stale consent.
6. As a maintainer, I want diagnostics that distinguish skipped checks, so that I understand the limits of an offline result.
7. As a reporter, I want one concrete question about missing criteria, so that I can make the Ticket actionable.
8. As a lead, I want Risk assessed independently of Complexity, so that a tiny sensitive edit still receives scrutiny.
9. As a planner, I want to replay failures and disagreements, so that I can predict escalation before paying for work.
10. As an owner, I want safe removal after editing an installed file, so that I retain my work.
11. As a new owner, I want one command that walks me through the Apps, keys, GitHub settings, files and a first test, so that I need no list of separate commands.
12. As an owner who was interrupted, I want to start the same command again and go on, so that I repeat nothing.
13. As an owner, I want the same walk to take the factory out again, so that a leftover rule or workflow does not surprise me.

## Implementation Decisions

- Read nested manifests, package managers, test names, workflow evidence and unknowns without imports, shell execution, installs or symlink traversal. Distinguish a suggested command from one that has passed.
- Use one planner for new, existing, adoption and installed modes. Show file changes, ownership, conflicts, manual prerequisites and the digest of what is approved. Recompute before applying. Keep local setup distinct from approval to provision remote resources.
- Separate the Factory Lockfile from the Installation Manifest. Preserve prior values and local changes. Resume from observed state. Diagnostics report every failure, return failure on unresolved errors and identify untested services.
- Offer [one guide](../adr/0015-guided-setup.md) for a person at a terminal. It adds explanations, order and checks around the planner, the provisioning and the removal, and asks for approval of the same exact plans. Everything it decides comes from the project and from GitHub. It never shows or stores a key.
- Compute an Execution Plan from state, event and trusted policy with no side effects. Distinguish applied, duplicate, stale, refresh and rejected events. Reconcile a missed push before relying on previous evidence.
- Use the lifecycle's routing thresholds. Decompose large work, escalate critical Risk, ask for missing acceptance criteria and respect blockers. A model can refine evidence within policy. It cannot reduce Risk or appoint an ineligible lead. Fall back deterministically and show missing coverage.
- Simulation uses fake results and people. Report projected assignments, checks, human decisions, limits, usage assumptions, transitions and terminal state. Live assessment requires separate explicit authorization and an available provider.

## Testing Decisions

Exercise the public CLI on disposable repositories like the discovery, setup and Simulation fixtures. Compare outputs and before/after trees. Replay the same events at the hosted runtime boundary to catch divergent decisions.

### Acceptance criteria

| Given or when | Observable result |
| --- | --- |
| A nested project contains a hostile test script and conflicting locks | Discovery names the script and ambiguity. No script runs and no file changes. |
| Identical wizard and unattended choices | The plan and digest match. Editing a target before apply invalidates consent. |
| Setup stops partway, then runs twice | Outstanding work completes without duplicates. A subsequent preview has no changes. |
| An owner customizes project configuration and requests removal | Preview identifies retained files, remote rules and manual steps. Approved removal preserves the customization and unrelated files. After removal takes effect, a new Ticket starts no factory Run. |
| A person stops the guide after any step and starts it again | It finds what is done, asks only for the rest, and creates nothing twice. |
| An App's key belongs to another App, or the App lacks a permission or its installation | The guide names what is wrong before it saves the key. |
| A folder is outdated or has unfinished work, or a rule blocks the default branch | The guide says so before it plans anything, and leaves the unfinished work out of its commit. |
| A ticket lacks criteria, has an open prerequisite or exceeds the size limit | The report respectively asks for clarification, holds work or requires decomposition. No provider starts. |
| A fake outage precedes a rejected change and a failed merge check | Simulation shows distinct accounting and a human escalation without network access or mutation. |

## Out of Scope

Creating remote resources during discovery, assuming every project uses TypeScript, live model calls by default and promising that offline diagnostics verify credentials.

## Further Notes

ADRs 0007 and 0008 govern plan parity. The guide belongs to this workstream and to v0.1.0, because it completes the setup that the release asks an independent developer to finish. Reuse this boundary for later upgrades, provider selection and delivery previews.
