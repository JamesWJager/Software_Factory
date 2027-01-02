# Let an uninvolved agent settle a dispute, where a person would be asked

Builds on [trusted status checks](0004-review-enforcement.md).

The author of a change can dispute what a reviewer finds, and both are agents. Without a third opinion, they repeat themselves until the limits send the ticket to a person, also when the ticket or the project's standards answer the question. An owner can now set `adjudication: true`, and an agent that neither worked on the ticket nor reviewed it decides. [How it works](../ticket-lifecycle.md#when-the-author-and-a-reviewer-cannot-agree) and [what it cannot do](../security.md#disputes-between-agents) are described elsewhere.

**It is off by default.** Until now, a finding that a reviewer stood by never passed without a person. An upgrade must not change that.

**It steps in only where a person would be asked.** Most disputes end when the reviewer reads the reasons, and a third agent in each of them would cost money for nothing. So there is no new number to set: `maxDisagreementRounds` and `maxAttempts` already say when the two have had their chance. The ticket stays in review meanwhile, because its review is not finished until the dispute is.

**A decision covers a finding on one commit, under one version of the ticket's words.** It does not reach the next commit or words that somebody changed. It also covers only what the author disputed. Rounds are counted by file, because a reviewer rarely says a thing twice in the same way. That is too loose for setting a finding aside: a new problem in the same file would pass although its author never looked at it. So a decision needs the same words, or the same line of the same commit. The decision about the commit is then made as always, from the checks, the reviews and the people, without the findings that were set aside. Nothing else in the gate knows about disputes, and so a decision cannot help a change past a failed check or a missing approval.

**It decides once.** A second dispute on the same ticket goes to a person. Otherwise agents could go on asking until one of them answers differently, and each time would be paid for.

**Critical findings and those of the security review stay with a person.** A wrong answer costs most where data can be exposed or lost, or a safeguard is at stake. The factory goes by the severity and by who found it, because it cannot judge reliably what a finding is about. That also keeps some harmless disputes with a person. We accept that.

We considered a majority of several agents. It costs more, and a question that the ticket leaves open does not get an answer by counting. An agent that is not sure says so, and a person decides.
