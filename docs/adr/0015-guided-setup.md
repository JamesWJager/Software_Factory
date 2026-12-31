# Walk a person through setup with one guide that handles their keys once

Builds on [one installation plan](0007-installation-plan.md) and [separate privileged operations](0006-agent-isolation.md).

The first real setups took a dozen commands, five pages on GitHub and three secrets. Most of what went wrong happened between the commands: a key in the wrong place, two App IDs mixed up, an empty secret that only a paid run revealed, a folder that was out of date. No single command could notice that. So `guide` leads a person through all of it in order and checks each step before the next. It is a layer on top. The plans, the approval of an exact plan and the commands for scripts stay as they are, and the guide uses them.

**It handles keys instead of leaving them to GitHub's page.** GitHub shows nobody the value of a saved secret, so a wrong one can only be found before it is saved. The guide signs a request with the App's key to see whether GitHub accepts it, where the App is installed and what it may do. With a Claude API key it asks Anthropic for the list of models, which costs nothing. It then passes the key to the GitHub CLI through its standard input. The CLI encrypts it for the one environment it belongs to. A key never appears on the screen, in an argument, in a file or in a message of an error. The App's key comes from the file that GitHub gives out, so nobody has to copy its text. People who prefer GitHub's page can still save every secret there, as the [separate commands](../installation.md#provision-github) describe.

**It needs the GitHub CLI.** That gives a sign-in without a token to create, copy or put into a variable, which differs between systems. It also brings GitHub's encryption without a new dependency here. The cost is one more program to install.

**It remembers almost nothing.** Each step looks at the project and at GitHub to see whether it is done, so an interrupted walk can go on, also from another computer once the files are pushed. Only the choices that are not in the project yet wait in a draft in the `.git` folder. The guide cannot look into a saved secret, so it says that and offers to replace it. A test at the end starts the factory on GitHub, which signs in with both Apps.

**It changes no setting that exists.** Where a rule blocks the setup or the removal, it opens the page, says what to press, and looks again. The commit holds the factory's files and nothing else, and it is never forced.

A form that creates an App from a [manifest](https://docs.github.com/en/apps/sharing-github-apps/registering-a-github-app-from-a-manifest) would hand over the key without a file. It needs a web server on the person's computer and a browser on the same one. The filled-in form works everywhere, so the guide starts with that.
