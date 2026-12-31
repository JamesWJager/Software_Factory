# Let a project name the Apps that may pass on an approval

The factory works on a ticket only after somebody with write access added `ready-for-agent`. Until now, a label that an App added with that person's token never counted, because it can appear without the person having seen the ticket. Owners who want tickets to run without them could not have an assistant that acts for them start the work.

A project can now list App IDs under `authorization.viaApps`. A label from a listed App counts as the approval of the person it acts for, if that person has write access. Without the setting nothing changes. We considered accepting every App that acts for such a person, and rejected it: the owner would trust each App that they ever connected to GitHub, without a decision about any of them. App IDs rather than names identify the Apps, because an owner can rename an App. The factory's own Apps are refused, since the approval of work has to come from outside the factory.

The cost is real. Whoever controls a listed App can spend the budget, and text in a ticket may persuade an assistant to approve it. The limits on cost and the later gates have to carry that risk, so the setting reaches no further than the start of work. It changes nothing about reviews, ending a pause or merging.
