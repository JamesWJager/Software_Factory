# Installation, upgrades, and removal

Start with the guide. It walks you through the whole setup in your terminal, and through the removal. The rest of this page describes the separate commands behind it, for scripts and for anyone who wants to do a part by hand. The setup skill and the remaining commands are planned. Command and package names are provisional.

## Set up with the guide

You need:

- [Node.js 24](https://nodejs.org) or newer, [pnpm](https://pnpm.io/installation) and [Git](https://git-scm.com)
- the [GitHub CLI](https://cli.github.com), signed in with `gh auth login` as an admin of your project's repository
- a project in its own GitHub repository. If the repository is private, GitHub needs to offer you environments and rulesets there, which takes a paid plan.
- a Claude API key with credit, or a Claude subscription

Get the factory once:

```sh
git clone https://github.com/JamesWJager/Software_Factory.git
cd Software_Factory
pnpm install --frozen-lockfile
```

If you switch Node.js versions with [nvm](https://github.com/nvm-sh/nvm), run `nvm install` in that folder before you install the packages. It reads the version from `.nvmrc`. With [nvm for Windows](https://github.com/coreybutler/nvm-windows), name the version yourself: `nvm install 24`, then `nvm use 24`. If you installed pnpm with npm, install it again for that version.

Then start the guide in that folder, with the path of your project:

```sh
pnpm guide ../my-project
```

The guide needs a real terminal window. You meet two kinds of things in it:

- **A question with a list.** You choose here. Move with the arrow keys and press Enter, or type how the option begins. Each option says what it does or what follows from it. Enter alone never says yes to anything.
- **A box that starts with "Your turn".** You do that somewhere else, mostly on GitHub's website. The box says where, and what comes first and last. Then you come back and choose "I have done it".

The guide first checks that both folders are clean and up to date. Then it goes through eight steps, and begins each one with what you do in it:

| Step | What happens |
| --- | --- |
| 1. Choices | It suggests level 3 and spending limits, and shows what it found in your project. Press Enter to use all of it, or move to a choice and press Enter to change it. The one that is marked says what it is for |
| 2. GitHub | It creates the labels, each in [its own color](ticket-lifecycle.md#what-the-colors-mean), the two environments that will hold your keys, and the [switches](delivery.md#emergency-controls) that stop the factory or one kind of its work |
| 3. Engineering App | This App opens the pull requests for the agents that write code, and looks after the tickets. The guide [lists the ones your other projects use](#use-the-apps-you-already-have). Choose one of them or type the App ID of another one, and drag its key file in. If you have none, the guide opens GitHub's form, filled in. You create the App, download its key and install it. The guide signs in with the key to check all of that, and saves it. An App that lacks a permission [shows up here](#when-an-app-needs-a-new-permission), before any file changes |
| 4. Review App | The same for the App that publishes the reviews of the agents that check the code. It has to be a second App |
| 5. Claude key | You paste it without it being shown. The guide checks an API key with Anthropic, which costs nothing, and saves it |
| 6. Your project | It writes the factory's files, commits only them, and pushes. If your default branch takes only pull requests, its question says so, and your yes [covers the pull request and its merge](#when-your-default-branch-takes-only-pull-requests) |
| 7. Try it | It creates the merge rule, turned off, and starts the factory once on GitHub to see whether both Apps can sign in. No AI runs unless there are tickets that are already approved or under way, and it names them before you say yes. [If the test fails](#when-the-test-fails), the guide says why, and you can try again at once |
| 8. First ticket and merge rule | It helps you start one small ticket, follows it until it is done, and then offers to turn the merge rule on. [More about this step](#your-first-ticket-and-the-merge-rule) |

**Nothing happens without your yes.** Before it creates, writes, deletes or pushes anything, it says what that is and waits. Where files or settings are about to change, Enter alone shows you every detail first, and then the guide asks again.

**Stop whenever you like** with Ctrl+C. Start the guide again, and it goes on from there. Until your project has its files, your choices wait in `.git/software-factory-draft.yml`, which Git never commits. No key is in it.

**Your keys go to GitHub and nowhere else.** The guide holds them in memory only, and hands them to the GitHub CLI, which encrypts them before it sends them. It never shows, logs or stores one. [Why it handles them at all](adr/0015-guided-setup.md).

#### When the test fails

The test is the last check, so nothing you did before it is lost. The guide reads on GitHub what the factory said and shows you that. For an App that lacks a permission, is not installed or is suspended, it also says what to press. Do that, and choose to try the test again. Each new try needs your yes, like the first one. You can also leave it for later: start the guide again and keep everything as it is until step 7.

#### When an App needs a new permission

A newer version of the factory can need a permission that your App does not have yet. The guide finds that in step 3 or 4, before it changes a file. When you give it an App's key, it sees what the App may do. GitHub shows that to nobody without the key. So if you keep a key that is saved already, the guide goes by two other things: what the new version needs and your installed one did not, and whether the last run on GitHub failed for that reason. Then it shows you the two places on GitHub where you give the permission, and can check the result if you give it the App's key file. It then saves that key on GitHub in place of the one there.

#### Use the Apps you already have

GitHub has no list of your Apps that the guide could read with your sign-in. Instead, it reads `.factory/config.yml` on the default branch of your other repositories, which names the two Apps of a project and what each is for. It looks at the 500 repositories of the project's owner that changed last and that your sign-in can see, and leaves out forks. This changes nothing, needs no new permission, and reads no key.

- It lists up to nine Apps, and says how many more there are.
- An App that is the review App of one project is never offered as an engineering App, and the other way round. You can still type its App ID.
- GitHub shows an App's name only beside what it did, such as a comment on a ticket. Until then, you see its App ID and its projects.
- An App that no finished setup uses is not found, and neither is one whose project your sign-in can't see. Type its App ID then.
- Only the key shows whether an App still exists. If somebody deleted it, the guide says so and lets you choose again.
- It still asks for a key file, because GitHub shows nobody a saved key. If you no longer have the file, make a new key for the App. The old one keeps working in your other projects, so don't delete it.

Read [what sharing a pair of Apps means](configuration.md#use-the-same-apps-for-several-projects) before you choose.

### Your first ticket and the merge rule

The last step asks two separate questions, and you can answer "not now" or no to both. The first one spends money. The second one changes who can merge.

**The ticket.** The guide suggests a small one if your project has no README or no contribution guide yet. You can also answer a few questions and let it write your own, pick a ticket that is on GitHub already, or follow one that is under way. It shows every word of the ticket and your spending limits. After your yes, it adds the label `ready-for-agent` in your name. It then checks that GitHub shows it that way, because a label added through an App counts only if the project [names that App](configuration.md#let-an-app-approve-work-for-you). From then on the factory works, and it costs money up to your limits.

Then the guide follows the ticket and says what happens, such as when you have to approve or merge. You can close it at any time, since the factory goes on without it. Start it again with the same command later, and choose the last step from the list.

**The rule.** The guide offers it once a ticket has worked. That means its pull request is merged, the ticket is closed as completed, and your review App reported on the pull request that it may be merged, which is what the rule waits for. In a project without checks of its own, the factory asks you to close the ticket yourself. With the rule on, nobody can merge before the factory has reported, people included. Before you answer, the guide says how your own pull requests [get past the rule](ticket-lifecycle.md#pull-requests-by-people), and warns you if the version of the factory in your project can't let them through. If the rule no longer fits your choices, or GitHub refuses, the guide says what to do instead.

Below level 3 there is no rule, and at level 1 there is no ticket either. While a [switch](delivery.md#emergency-controls) that the next step needs is off, the guide says which one. It then starts no ticket and leaves the rule alone, but it still follows a ticket that is under way.

### Check, change or remove it later

Start the guide again with the same command. It asks whether you want to go through the setup again, remove the factory, or go on with [the last step](#your-first-ticket-and-the-merge-rule). Going through it again finds what is missing, brings the project to the version of your copy of the factory, and lets you replace the engineering App, the review App or a key. It never goes back to an [older version](#upgrade-to-a-newer-version).

#### When your default branch takes only pull requests

That is so once the merge rule is on. The guide sees it before it pushes, and tells you so in its question. With your one yes, it does all of this while you wait:

1. It opens a pull request with only the factory's files.
2. It waits until your project's own checks have passed. If one fails, it stops there and tells you.
3. It adds the label [`skip-factory-review`](ticket-lifecycle.md#pull-requests-by-people) in your name. This lets these files in without a review by the factory. The rule stays on.
4. In a public repository it starts the factory once, because GitHub [does not tell it about labels](ticket-lifecycle.md#from-a-ticket-to-a-pull-request) there. Like every start, this also goes on with tickets that you have approved.
5. Once the factory's check has passed too, it merges the pull request and brings your folder up to date.

It labels and merges only the commit it made. If somebody adds to that branch, it stops. When something else stops it, it says why and shows you what is left to do on GitHub. You can also let it try again, or stop with Ctrl+C and start the guide again later.

Two cases need more from you:

- **Somebody else has to approve** pull requests in your project, GitHub merges them through a queue, or the rule comes from your organization. The guide then only prepares the branch, and you finish it on GitHub.
- **The factory can't answer the label.** Your version may not know it yet, which happens only once, or the factory is turned off. Then the rule has to be off for a moment, or GitHub refuses the files. This takes three parts, and the guide lists them before you start: you turn the rule off on GitHub, the guide pushes the files, and you turn the rule on again. That it goes off and on is expected, and the guide checks that it is on again.

The removal makes sure that the merge rule is off first, because it would block every pull request. Then it shows which files go, deletes them after your yes, and pushes that. Your keys, the engineering App, the review App, the rule, the switches and the labels stay on GitHub, and the guide tells you where to delete them.

### Set the factory up on its own repository

The factory can build small tickets for itself. Until v1.0.0 [a few limits apply](adr/0013-trusted-predecessor.md#until-v100), because no accepted release can judge a change to the factory yet. You set them yourself. The guide reminds you of them, and starts no ticket before the first one is set.

You need two copies of this repository on your computer. They are only two folders that belong to the same repository on GitHub, so you create no second one there. The guide runs from the first folder, and that one decides which version will work for you. The second is the project. You can delete it after the setup, and make it again when you want to change something. Run this in the first one:

```sh
git clone https://github.com/JamesWJager/Software_Factory.git ../software-factory-project
pnpm guide ../software-factory-project
```

| Limit | How you set it |
| --- | --- |
| Every change needs your approval | In step 1, move to **Security**, press Enter and choose **Enterprise**. The suggested profile, `team`, asks for it only where it recognizes a protected file by its name. Here it would miss most of the code that decides what may be merged |
| You merge, never the factory | Keep level 3, which step 1 suggests |
| The merge rule comes last | It blocks every pull request that the factory did not open, until you [let it through with a label](ticket-lifecycle.md#pull-requests-by-people). Earlier versions don't notice that label in a public repository. So the guide offers the rule here only after you went through the setup with the version it runs from |
| The version stays fixed | The project runs the version that your first copy had during the setup. Only you change it: update that copy, run the guide again, and say yes to the new files, or use the [upgrade command](#upgrade-to-a-newer-version) |
| Small tickets only | Add `ready-for-agent` to small tickets only. Leave out work on what the factory may start, publish or merge |

Keep the spending limits of step 1, too. Read each change yourself before you merge it, because a review by the factory is only advice here. To stop everything, disable the workflow **Software Factory** under **Actions** on GitHub, or [remove the factory](#check-change-or-remove-it-later) again.

## Choose an entry point

Besides the guide, you can run each command yourself, supply configuration for non-interactive use, or later invoke `/setup-software-factory` in a coding agent. The setup skill will interview the owner and invoke the same [installation operations](adr/0007-installation-plan.md) as the CLI. All paths show an exact plan before they change anything, and produce equivalent validated configuration for the same choices.

| Project | Starting point |
| --- | --- |
| New | Establish engineering conventions and factory infrastructure. |
| Existing | Assess compatibility and identify resources to preserve before changing anything. |
| Existing factory | Inventory the installation and preview adoption, migration, or upgrade. |

The CLI detects which case applies and shows it as the mode:

| Mode | When | Effect |
| --- | --- | --- |
| `new` | Only a README, license or Git files | Also proposes a starter `AGENTS.md` |
| `existing` | A project without factory files | Leaves everything already there alone |
| `adoption` | Factory files with no record of installing them | Takes over a recognizable lockfile and keeps the configuration |
| `installed` | A recorded installation | Updates files nobody has edited |

Pass `--mode` to stop if the project is not what you expected.

## Discover and plan

Inspect manifests, frameworks, databases, test commands, documentation, existing agent guidance, CI, deployment configuration, and safeguards. Offer an optional AI assessment of architecture and gaps. Obtain explicit authorization before sending repository contents to a provider. Present the proposed team, configuration, and documentation needs for review.

Keep the minimal project configuration in `.factory/config.yml` and exact revisions in `.factory/factory.lock`. Setup also writes `.github/workflows/software-factory.yml`, a [thin workflow](adr/0010-thin-entry-points.md) that runs the pinned factory. Until the configuration names the engineering App and the provider secret, it only checks that the runtime fits the project when you start it by hand. After that, run setup again to get the jobs that [work on tickets](ticket-lifecycle.md#from-a-ticket-to-a-pull-request). Projects can add local `agents/`, `skills/`, `policies/`, and `environments/` under `.factory/`. Keep secret values out of these files.

### Preview the plan

Run `node dist/apps/cli/src/main.js plan [project] [--config <file>] [--json]`. It writes nothing and makes no network calls. Without `--config` it starts from the project's existing configuration. Otherwise it uses the defaults, suggests leaving out specialists for technology the manifests do not mention, and lists the workflows that [check a push or a pull request](configuration.md#name-the-projects-checks).

Each file has an owner and an action:

| Action | When |
| --- | --- |
| `create` | The file does not exist, or was deleted after setup. |
| `update` | The factory wrote it and nobody has edited it. |
| `unchanged` | It already matches. An owner's formatting and comments stay. |
| `conflict` | Someone else created it, or the owner edited it. |

The command exits with 2 when there is a conflict. The preview shows what the factory would write but never existing content, which could hold a secret. GitHub settings read `unverified` because the preview does not contact GitHub, and secrets are always a manual step. The plan ends with a digest that changes when a proposed change does, or when a file it would touch does.

### Approve and apply

Run `node dist/apps/cli/src/main.js setup [project]`. In a terminal it shows what it detected and the proposed team, then asks for each choice. If you wrote or edited `.factory/config.yml`, setup keeps it and asks nothing. Edit that file to change your choices. Elsewhere, or with `--no-interactive`, supply the same choices as flags or with `--config`. Both routes build the same configuration, so the same answers give the same plan.

Setup writes files only after you approve that exact plan: answer `yes`, or run it again with the same choices and `--approve <digest>`. It exits with 3 when a plan is waiting for approval. Setup plans again before writing and stops if the project, the choices or the factory changed since the preview. It never writes while a conflict is open.

`.factory/installation.json` is the installation manifest. It records each file the factory writes and what was there before. Setup records its intent before it writes, so running it again after an interruption proposes only what is missing. Commit the manifest with the other files.

### Provision GitHub

Run `node dist/apps/cli/src/main.js provision [project] --repository <owner/name>` to compare the repository's settings with what the factory needs. Set `GITHUB_TOKEN` to a token of yours that can administer the repository. A fine-grained token needs write access to Administration, Environments, Issues and Variables, and read access to Actions. The factory's own Apps cannot change settings. The first run changes nothing and ends with a digest. Run it again with `--approve <digest>` to apply the plan.

| Setting | What is created |
| --- | --- |
| Labels | One for each ticket state, in [its own color](ticket-lifecycle.md#what-the-colors-mean). With a review App also `skip-factory-review`, for [pull requests by people](ticket-lifecycle.md#pull-requests-by-people) |
| Environment `factory-trusted` | Holds the keys of the engineering App and the review App. Only jobs on the default branch can use it |
| Environment `factory-agents` | Holds the provider credential, with the same limit |
| Ruleset `Software Factory` | Requires a pull request and the check `Factory / merge-eligibility` from the review App. Its rule "Require branches to be up to date before merging" follows [your choice](configuration.md#choose-whether-pull-requests-must-be-up-to-date). It starts turned off |
| Variables | One for each [switch](delivery.md#emergency-controls) that works, with the value `true`. Whoever wants to stop something only changes a value there. A project obeys a switch once it runs a version of the factory that knows it |

What exists stays as it is, with one exception. A label gets the color of its state when nobody chose its color: it still has the light blue that earlier versions gave every label, or the gray of a label that was created without a color. The preview lists each one as `update`, and a color that you picked stays. A switch that exists is never changed, whatever it says. When an environment or ruleset of the same name does not fit, the preview says what to do instead. The same goes for whatever only you can do: adding secrets, pushing the workflow file, and turning on the ruleset once the factory works on a test ticket. [The guide](#your-first-ticket-and-the-merge-rule) can do that last part for you. From then on the ruleset also holds back pull requests by people, until an admin [lets one through](ticket-lifecycle.md#pull-requests-by-people).

GitHub does not offer environments and rulesets in every plan. The command reports what GitHub refused and goes on with the rest. Without the switches the factory works as well, and the preview says which access your token lacks for them. Without the environments, keep the App keys out of the repository, because any branch could read them. The command also cannot see whether your Apps are installed, so it reminds you to check.

The installation manifest does not record these settings yet. Once created they count as yours, and removing the factory leaves them in place.

### Upgrade to a newer version

A project stays at the version it was set up with until you move it. There are two ways:

- **The guide** brings a project to the version of your copy when you [go through the setup again](#check-change-or-remove-it-later). It writes the files and brings them to GitHub for you. It doesn't stop the factory first, and doesn't list what is new.
- **The upgrade command** shows you first what is new and what changes. It only writes the files, and lists what is left for you on GitHub, in the right order.

To use the command:

1. In your project's folder, go to the default branch and run `git pull`, so that it compares what your project really uses.
2. In the factory's folder, get the new version:

   ```sh
   git switch main
   git pull
   pnpm install --frozen-lockfile
   ```

3. Start the upgrade there, with the path of your project. Note the name: `pnpm upgrade` is a command of pnpm itself, and would change the factory's own packages.

   ```sh
   pnpm upgrade-project ../my-project
   ```

The preview shows both versions, the files and pinned versions that change, new settings with their defaults, new permissions of your Apps, and new switches. It contacts nobody. Nothing is written until you answer yes, and you can look at every changed line first. Then follow the steps that it lists. In short: open a pull request, let the work under way end, stop the factory, give an App its new permission, merge, and turn the factory on again. It leaves out what an upgrade doesn't need. If you lose sight of the steps, start the same command again. It shows them until the new version is on your default branch and you have pulled it.

- **What stays:** your choices, your comments, the time limits of the workflow, and who may merge. An upgrade never [starts automatic merges](configuration.md#let-the-factory-merge-by-itself). If your project is at level 4 and its version could not merge yet, the preview says what you would add to allow them. The new version reads the records of earlier ones as they are.
- **What it refuses:** a file of the factory that somebody edited, a project that already uses a newer version, a version that your copy of the factory doesn't know, and a format that it can't read. It also runs only from a version that is on GitHub, because your project loads it from there. It says why, and changes nothing. The guide and `setup` refuse an older or unknown version and an unknown format in the same way.
- **New permissions:** GitHub shows what an App may do in a project only to the App itself, and the command has no key. So it goes by what the two versions need, and asks you to look.
- **Going back:** an older version may refuse what a newer one wrote to its records. So undoing the pull request is not always enough, and going back is not supported.

For scripts, run `node dist/apps/cli/src/main.js upgrade [project]` after `pnpm build`. Without a terminal it shows the preview with a digest and exits with 3. Run it again with `--approve <digest>` to write the files. An approval lapses when the project or the plan changes. `--json` prints the whole plan. It exits with 2 when there is a conflict, and with 1 when it refuses.

### Diagnose and remove

Run `node dist/apps/cli/src/main.js doctor [project] [--json]` to check the configuration, team, installation manifest, lockfile and workflow. You may change the time limits, comments and formatting of the workflow, and later updates keep your time limits and comments. Any other edit fails the check and stops setup, because small changes can let a credential out. Undo it, or delete the file and run setup again. Every check runs even when another fails, and the command exits with 1 if any did. GitHub and provider checks read `skipped` because the command contacts neither. [The guide](#set-up-with-the-guide) does check them.

Run `node dist/apps/cli/src/main.js uninstall [project]` to preview a removal, then again with `--approve <digest>` to apply it. Files the factory created are deleted. A lockfile it replaced goes back to its earlier content. Files you edited stay, and so does everything the factory did not write. The workflow also goes when you changed only its time limits, comments or formatting. If you changed more, it stays. It can then go on starting the factory until you delete it, and the preview says so.

Nothing on GitHub is removed: the labels, the environments with their secrets, the Apps, the switches and the ruleset stay. If the ruleset is on, turn it off or delete it before you merge the removal. Without the factory nobody reports the check `Factory / merge-eligibility`, so the ruleset would block every pull request into the default branch, the removal included.

## Resolve skills and teams

Install selected [Matt Pocock skills](https://github.com/mattpocock/skills) and their dependencies automatically at pinned revisions. Preserve attribution, detect duplicate installations, and allow additional libraries. [skills/bundles.yml](../skills/bundles.yml) defines the available bundles. Check availability at the selected upstream revision, including the in-progress factory design skill.

Build specialist skills for engineering, databases, infrastructure, testing, and factory operations. Each SKILL.md describes scope, practices, failure modes, verification, and authoritative references. Review third-party skills before use.

A versioned Git repository can publish a team definition with agents, skills, and proposed policies. Preview permissions, validate dependencies, and require explicit trust approval before installing. Project protections still apply. Initial distribution requires no central marketplace.

## Apply and verify

Preview file changes, GitHub App registration manifests, labels, environments, variables, branch rules, required checks, workflows, templates, and schedules. The parts that exist are described above. Preserve existing resources, obtain approval before applying changes, [guide manual GitHub steps](#set-up-with-the-guide), and verify the result. Rerunning an interrupted installation should complete outstanding steps without duplicating resources.

Run non-destructive diagnostics for configuration, skill and agent resolution, authentication, permissions, provider connectivity, and branch compatibility. Offer optional certification with a disposable ticket, isolated implementation, test PR, independent review, and verified cleanup. Certification never deploys to production. Activation requires owner confirmation.

## Operate and maintain

The CLI covers setup, diagnostics, [upgrades](#upgrade-to-a-newer-version) and removal. Planned are agent and skill management, team import, configuration validation and explanation, status, pause, resume, execution, retries, audit, usage, and incidents. Provide JSON output for automation where appropriate. Start with GitHub Issues, PRs, Actions summaries, and CLI reports. Preserve structured reporting data for a later dashboard.

The [stable release proposal](specs/v1.0.0.md) adds the npm package, and describes how consumers can decline an upgrade or recover manually. Offer updates through pull requests with release notes, compatibility results, migration previews, and rollback instructions. Keep installed behavior pinned until the update is approved and applied.

Maintain an installation manifest of owned resources and original settings. Preview removal, restore prior settings where safe, flag conflicting user edits, and preserve historical issues and PRs. Remove only factory-owned resources unless the owner explicitly directs otherwise.
