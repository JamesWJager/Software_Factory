# Software Factory

A software factory coordinates software engineering work from an idea or ticket through verification, review, and release. This vocabulary builds on [Matt Pocock's software-factory skill](https://github.com/mattpocock/skills/tree/main/skills/in-progress/software-factory).

## Language

**Software Factory**:
A system that turns tickets, pull requests, and scheduled work into verified, merged, and released software.

**Task**:
A repeatable kind of work a **Software Factory** performs, such as implementation, review, or incident investigation.
_Avoid_: Job, workflow, action (when describing the work itself).

**Trigger**:
An event that makes a **Task** eligible to run.

**Run**:
One execution of a **Task** in response to a **Trigger**.
_Avoid_: Session.

**Runner**:
The disposable execution environment for a **Run**.

**Orchestrator**:
The component responsible for coordinating **Triggers**, **Runs**, scheduling, and their lifecycle.

**Ticket Tracker**:
The service holding work requests and their state.

**Ticket Source**:
A person or external service that submits work to the **Ticket Tracker**.

**Git Host**:
The service holding source control, branches, pull requests, and reviews.

**Observability Platform**:
A service that exposes the logs, traces, and results of **Runs** to operators.
