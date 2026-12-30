# Give each project a thin workflow that calls a pinned action

A project's workflow says when the factory runs, which environment each job uses and which factory commit it trusts. A composite action in this repository does the rest. GitHub downloads the whole repository at the pinned commit to run the action, so the runtime, agents and skills all come from that one revision.

A reusable workflow would be thinner still. But GitHub gives a called workflow only the secrets its caller names. A caller has no environment, so it would name App keys that it cannot see, and a missing key arrives empty without an error. It would also hide which job holds which credential from the owner who has to approve the file. The cost is that a change to the jobs themselves needs a new workflow file in each project, which setup proposes like any other update.
