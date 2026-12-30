# Keep the factory's state on a Git reference

Labels and comments cannot stop two runs from claiming one ticket, because GitHub accepts both writes. Moving a Git reference can: without force, GitHub refuses a commit that does not contain the current one. The factory therefore keeps ticket records and the budget ledger as JSON files on `refs/factory/state`, and a save is one commit that changes them together. A writer that started from an older version reads again and decides again.

The reference is not a branch, so it starts no workflow and stays out of the branch list. Its commits are a history of every decision. It needs the App's existing `contents: write` permission and no other service. Anyone who can read the repository can fetch it, so it holds nothing secret. Anyone who can push to the repository can change it, as they can change the code. Every writer shares one reference, which suits tens of concurrent runs. A larger installation can replace the store behind its interface.
