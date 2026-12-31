# Keep one finished pull request up to date at a time

GitHub can require that a pull request contains the latest default branch before it is merged. That finds changes that pass alone and break together, but each merge then puts all other pull requests behind. The factory used to create its ruleset with this rule and did nothing about pull requests that fell behind, so a person had to update each one, and its reviews and approval started again.

Whether that is worth its price depends on the project, so the owner decides with `pullRequests.requireUpToDate`. It is off by default: a change is then reviewed once, and the check of the default branch after each merge finds what only breaks together. When it is on, the factory updates finished pull requests itself. No decision about the earlier commit carries over, because the result of the merge is a commit that nobody has checked.

Several finished pull requests are the difficult case. Updating all of them after each merge costs a round of paid reviews for each, and only one of them can use its round. The factory therefore updates one and leaves the others behind until that one is merged or goes to a person. The price is that they become ready one after the other. A limit on the updates of one ticket keeps a pull request that nobody merges from costing money for as long as others are. We considered testing several changes together, as merge queues do, and left it out: it needs merges by the factory, which stay with people.

Git cannot merge two changes of the same lines. The agent that wrote the change then gets the merge with the conflicts marked, because it can judge what both sides want better than a rule that prefers one. Trusted code makes the same merge again and compares the result with it, so an agent answers only for what it did itself, and what the default branch brought along is taken from GitHub and not from the agent's machine. The commit has both parents, like any merge.

The factory's App cannot change workflow files, and GitHub may refuse a merge that brings such a change along. That stays with a person, because the permission would let whoever controls the App rewrite the project's checks.
