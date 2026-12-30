# Separate agent execution from privileged operations

An agent can encounter misleading instructions in a ticket or execute code supplied by a pull request. Even when a specialist has a dedicated GitHub App identity, a separate trusted job validates its structured output against approved policy and performs authorized writes. The extra handover and validation work keeps App keys, merge authority, and production credentials out of agent environments.
