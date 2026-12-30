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

## Agents and permissions

**Agent**:
A reusable specialist defined by its responsibilities, expertise, and the **Tasks** it can perform.

**Skill**:
A reusable set of instructions an **Agent** can apply to a **Task**.

**Identity**:
The account or application credited with an operation on the **Git Host**. Several **Agents** may share one **Identity**.

**Execution Provider**:
The software that runs an **Agent** using a chosen model.

**Autonomy Level**:
The set of **Tasks** a project allows the **Software Factory** to perform without human intervention.

**Protected Change**:
A change that requires human approval under project policy at every **Autonomy Level**.
