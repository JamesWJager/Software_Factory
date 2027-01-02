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

**Skill Bundle**:
A reusable group of **Skills** with explicit dependencies that several **Agents** can share.

**Capability**:
An area of expertise that qualifies an **Agent** for particular work.

**Role**:
The responsibility an **Agent** takes on for a particular **Task**, such as implementing or reviewing.

**Lead Agent**:
The **Agent** accountable for integrating contributions and addressing feedback on one ticket.

**Identity Profile**:
An installation's mapping from **Roles** or individual **Agents** to **Identities**.

## Tickets and review

**Specification**:
An agreed description of the intended outcome, constraints, and acceptance criteria for a change.

**Ticket**:
A unit of work tracked independently against a **Specification** or a reported problem.

**Complexity**:
An estimate of the effort and coordination a **Ticket** requires.

**Risk**:
The potential harm if a change fails, independent of its **Complexity**.

**Blocking Finding**:
A review finding that must be resolved before the change can merge.

**Rework**:
A follow-up **Task** assigned to the **Lead Agent** to correct an existing change.

**Adjudication**:
An independent assessment of conflicting findings, or of one that the author of a change disputes, against the **Specification**, project standards, and evidence.

**Development Verification**:
The checks that establish whether a merged change works on the development branch.

**Clearance**:
An admin's decision that one commit of a pull request may be merged, although the **Software Factory** neither opened nor reviewed it.
_Avoid_: Bypass, override, approval.

## Delivery and recovery

**Release Candidate**:
A specific source revision and its associated build artifacts under evaluation for release.

**Promotion**:
Advancement of a verified **Release Candidate** to the next delivery stage.

**Deployment Provider**:
An integration that deploys a **Release Candidate** using the project's infrastructure and supported rollout strategies.

**Observation Period**:
The interval after deployment when the factory compares production health against the project's baseline.

**Rollback**:
Restoration of a previously verified application release compatible with the current database state.

## Operating controls

**Security Profile**:
A project's starting set of approval, isolation, credential, budget, and audit retention policies. It applies independently of the **Autonomy Level**.

**Permission**:
An explicit grant for a specific operation during a **Run**. An **Agent** may have the **Capability** to do work without permission to perform it.

**Circuit Breaker**:
A control that pauses an affected operation when a configured pattern of failures or excessive usage occurs.

**Switch**:
A control with which a person stops one kind of the factory's operations until someone turns it on again. Unlike a **Circuit Breaker**, it never changes by itself.
_Avoid_: Flag, toggle.

**Order of Merges**:
The turns of the pull requests that are ready to merge: a repair of the default branch first, then by the moment each of them first became ready.
_Avoid_: Merge queue, which is a feature of GitHub.

**Automatic Merge**:
A merge that the factory makes itself, because the owner of the project lets it. It takes one at a time, in the **Order of Merges**.

## Installation

**Team**:
A shareable selection of **Agents**, **Skills**, and proposed policies for a project.

**Installation Plan**:
The proposed changes to a project's files, resources, and settings for an installation or upgrade.

**Factory Lockfile**:
The record of the exact factory, **Agent**, **Skill**, and **Team** revisions selected by a project.

**Installation Manifest**:
The record of resources the factory created or changed and their prior settings.

**Certification**:
A controlled exercise of the installed factory using disposable test resources.

## Execution and distribution

**Execution Plan**:
The operations the **Orchestrator** selects from current state, an incoming event, and project policy.

**Simulation**:
An evaluation of an **Execution Plan** that shows expected outcomes without changing the project or its external services.

**Compatibility Manifest**:
A release record identifying compatible CLI, runtime, workflow, registry, and configuration schema versions.
