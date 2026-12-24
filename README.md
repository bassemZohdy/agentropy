# Agentropy

**Composable, capability-driven multi-agent framework for reliable autonomous work.**

Agentropy models agents as reusable definitions with configurable capability profiles, independent logical identities and lifecycles, and pluggable execution backends. It supports conversational, task-oriented, monitoring, and coordinating agents, with visible delegation and a unified user experience.

> **Project stage:** M1 walking skeleton complete (2026-11-05, [retrospective](docs/review/2026-11-05-m1-retrospective.md)); M2 complete (2026-11-06) for a single-process runtime with pluggable remote providers — A2A 1.0 JSON-RPC and custom brokers, an OpenAI-compatible reasoning adapter, workflow engines, OpenTelemetry, tenant quotas and a [threat model](docs/security/threat-model.md). M3 complete (2026-11-06; see [CHANGELOG](CHANGELOG.md) FEAT-028 for what is and is not covered): a PostgreSQL store adapter ([ADR-0028](docs/adr/0028-postgresql-store-adapter.md)) passes the shared store conformance suite, and several workers (in-process or separate processes) can share one store with exactly-once dispatch, fair tenant ordering and cross-worker cancel; instances can be upgraded and rolled back with an audit trail, and checkpoints carry codec versions ([ADR-0029](docs/adr/0029-upgrades-and-version-migration.md)); the audit trail has retention floors, legal holds, receipted disposal and external anchors; a Conductor workflow adapter and a reusable [conformance kit](docs/conformance-kit.md) cover a second workflow engine; a container image and Kubernetes/OpenShift manifests come with a [self-hosting guide](docs/deployment.md), and [SLOs](docs/slo.md) are set from measurements; runtimes discover each other's agents through A2A agent cards. Release: v0.1.0 is on npm (`@agentropy/*`, with provenance) and GHCR (`agentropy-host`, signed with cosign); live-cluster tests, A2A streaming and [PostgreSQL server benchmarks](docs/review/2026-11-06-postgres-server-benchmarks.md) are done too. Not yet: API stability. Only what is listed in [CHANGELOG.md](CHANGELOG.md) under a drained root is implemented and tested.

## See it run

<p align="center"><img src="docs/media/demo.svg" alt="Three terminal runs: a reminder task waits on a timer and completes; a monitoring agent watches ACME and tells the user it fell to 99; an expense of 4200 waits for the manager to approve, then is paid" width="720"></p>

Three runs of the examples, each with its real result: `pnpm example:quickstart` (a task that waits on a timer, then completes), `pnpm example:price-watch` (a monitoring agent reports through the assistant that ACME fell to 99) and `pnpm example:expense-approval` (a task waits for the manager's approval, then pays). Also as a [video](docs/media/demo.mp4). The demo is rendered from the examples' real output by `scripts/make-demo.mjs`.

## Why Agentropy?

An AI assistant can delegate an objective to a specialized agent that works across conversation sessions, uses scheduled or event-driven execution, invokes tools and deterministic workflows, and reports meaningful progress or results. Users interact primarily through one conversational assistant, while optionally seeing agents and their assignments.

Agentropy separates **multi-agent collaboration (the user-facing model)** from **workflow and runtime execution (implementation mechanisms)**. A workflow can power an agent; an agent does not have to run an LLM continuously. Agentropy aims to provide consistent identity, capability, delegation, reliability, and governance contracts, rather than build another general-purpose workflow engine.

## Core model

- **Agent definition:** Versioned specification of identity, role/profile, required/default/optional capabilities, policies and runtime requirements.
- **Agent instance:** Logical, owned, persistent agent identity created from a definition; independent of any single process.
- **Delegated task:** A bounded objective assigned to an agent, with its own status, ownership, audit trail, and reporting.
- **Execution:** An individual attempt or continuation of work. A task may involve multiple executions; a process/worker is not an agent identity.
- **Agent profile:** Reusable capability bundle (e.g. Conversational, Task, Monitoring, Coordinator, Specialist) with required, default, and optional capabilities.
- **Capabilities:** Composable behaviors and guarantees, with explicit contracts, policies and provider dependencies. Durability is a runtime guarantee, while autonomy is a constrained decision policy.
- **Registry:** Discovery of definitions and capabilities; separately tracks logical instances.
- **Pool:** Capacity, scheduling and leases of physical execution resources; always-on agents need not permanently occupy workers.
- **Runtime:** Lifecycle transitions, execution, checkpointing, resumption and recovery through pluggable providers.
- **Inbox:** Durable progress, outcome, approval and notification records; the main assistant communicates with the user according to preferences and importance.

## Conceptual architecture

```mermaid
flowchart TD
  U[User] <--> C[Main Conversational Agent]
  C <--> D[Delegation and Messaging]
  D <--> R[Agent Registry and Directory]
  D --> T[Task Agent]
  D --> M[Monitoring Agent]
  D --> S[Specialist Agent]
  T --> RT[Agent Runtime and Pool]
  M --> RT
  S --> RT
  RT --> P[Capabilities and Execution Providers]
  P --> W[Workflows, Schedulers, Events, Tools, AI]
  T --> I[Shared User Inbox]
  M --> I
  S --> I
  I --> C
```

How one delegated task runs, as the code does it (each box and line names its file; the policy is asked twice, at accept and again at dispatch):

![A caller delegates through LocalApp to TaskService, which asks the policy, then writes the task and an outbox event to the store; the runtime tick finds the due execution, asks the policy again, runs the agent handler, stores the outcome, and the outbox relay carries it to the inbox.](docs/diagrams/delegation-flow.svg)

A waiting task holds no worker: its checkpoint and wake-up are stored in one transaction, and a due wake-up queues a new activation.

![The runtime calls the agent handler, which answers waiting with a checkpoint; the runtime stores the checkpoint and wake-up and frees the worker; when the timer is due the wake-up service queues an execution, and the runtime calls the handler again, which completes.](docs/diagrams/wait-and-wake.svg)

Definitions, instances, tasks, and executions are separate persisted concepts. Delegations and results cross agent boundaries through explicit, authorized messages. The diagram is logical; components do not each require their own service.

## Initial profiles

| Profile        | Required / default (see [Capability v1](docs/contracts/capability-v1.md)) | Optional additions                                   |
| -------------- | ------------------------------------------------------------------------- | ---------------------------------------------------- |
| Conversational | Conversation, session context; delegation by default                      | Memory, tools, reasoning                             |
| Task           | Durable execution; notification by default                                | Scheduling, events, workflow, reasoning, human input |
| Monitoring     | Event handling, durable execution; scheduling and notification by default | Delegation, reasoning                                |
| Coordinator    | Delegation, durable execution                                             | Conversation, workflow, reasoning                    |
| Specialist     | Tool use by default                                                       | Reasoning, memory, conversation                      |

Profiles are templates, not a rigid inheritance hierarchy. Required capabilities are enforced; defaults may be overridden. A Task Agent need not be scheduled: scheduling is supported when needed.

## Non-goals (initial scope)

- Replacing Temporal, LangGraph, Quarkus Flow, or another workflow/agent runtime.
- Treating every workflow as an LLM agent, or requiring continuous model inference for always-on behavior.
- Enforcing a single framework, vendor, language, UI, transport, or cloud provider.
- Building a centralized distributed orchestration platform in the first milestone.

## Agent Skills for coding agents

[`plugins/agentropy/skills/`](plugins/agentropy/skills/) holds five [Agent Skills](https://agentskills.io) (build an agent, deploy, A2A, operate, contribute), packaged as a Claude Code plugin and readable by any harness that supports the format. In Claude Code:

```text
/plugin marketplace add bassemZohdy/agentropy
/plugin install agentropy@agentropy
```

Other harnesses: `node scripts/install-skills.mjs <skills folder>`. Details in [docs/skills.md](docs/skills.md); [AGENTS.md](AGENTS.md) summarises the repository for agents.

## Documentation

- **All documents:** [Documentation index](docs/README.md)
- **Start here:** [Quickstart](docs/quickstart.md) (`pnpm example:quickstart`) · [API reference](docs/api.md) · [Compatibility matrix](docs/compatibility.md)
- **Run it:** [Self-hosting guide](docs/deployment.md) · [SLOs](docs/slo.md) · [Conformance kit and failure matrix](docs/conformance-kit.md)
- [Vision and scope](docs/vision.md)
- [Requirements](docs/requirements.md)
- [Walking skeleton (M1) scope and acceptance checks](docs/poc-scope.md)
- [Architectural reuse assessment from langgraph-flows](docs/reuse-from-langgraph-flows.md)
- [Task lifecycle and version compatibility](docs/runtime-contract.md)
- [Agent messaging contracts](docs/messaging-contract.md)
- [Human actions and proactive priority](docs/human-actions.md)
- [Architecture](docs/architecture.md)
- [Core Agent Contract v1](docs/contracts/agent-v1.md)
- [Core Capability Contract v1](docs/contracts/capability-v1.md)
- [Pluggable Communication Contract v1](docs/contracts/communication-v1.md)
- [Error Contract v1](docs/contracts/errors-v1.md)
- [Agent Implementation Contract v1](docs/contracts/agent-implementation-v1.md)
- [Tool Contract v1](docs/contracts/tool-v1.md)
- [Skill Contract v1](docs/contracts/skill-v1.md)
- [Security Contract v1 (M1 PEP/PDP/audit)](docs/contracts/security-v1.md)
- [Domain model](docs/domain-model.md)
- [Capabilities and profiles](docs/capabilities.md)
- [Registry, pool and runtime](docs/registry-runtime.md)
- [Delegation, inbox and user experience](docs/collaboration.md)
- [Security, reliability and operability](docs/operations.md)
- [Architecture decision records](docs/adr/README.md)
- [Design review 2026-11-04](docs/review/2026-11-04-design-review.md)
- [Active backlog (todo-skills)](TODO.md) · [acceptance matrix](docs/plans/acceptance-matrix.json) · [readiness signoff](docs/review/2026-11-05-readiness-signoff.md)
- [Change log](CHANGELOG.md)

## Cross-project design reuse

The [langgraph-flows assessment](docs/reuse-from-langgraph-flows.md) captures reusable patterns from an existing Flow-centered platform, adapted here for Agentropy's **agent-centered** abstractions. It contributes requirements and design considerations only: no code or runtime dependency has been imported.

## Working principles

Keep the core contracts small; prefer composition over inheritance and provider adapters over coupling. Treat security boundaries, durability claims and autonomy policies as explicit. Every implementation milestone should include acceptance checks, examples and concise automated tests.

## Status and contributions

Architecture readiness gates are closed ([signoff](docs/review/2026-11-05-readiness-signoff.md)) and the backlog runs on [todo-skills](https://github.com/bassemZohdy/todo-skills): `TODO.md` is the live task tree, `CHANGELOG.md` records verified roots. Implemented functionality is exactly what drained roots in the changelog describe: contract types and schemas, the acceptance resolver, registries, tools, skills, the SQLite store, the task service and runtime, communication routing, wake-ups, the outbox relay and inbox projection, conversation turns with briefing, human actions, the ADR-0024 dispatch gate with mandatory audit intent, a local `createLocalApp` facade for the `AgentService` operations, offline AC/SEC suites for every M1 criterion, and the two runnable journeys: `pnpm example:price-watch` (J1, no model) and `pnpm example:expense-approval` (J2, fake model plus human approval). The single-process M1 walking skeleton is complete; see the [M1 retrospective](docs/review/2026-11-05-m1-retrospective.md) for what it does not cover. M2 and M3 are delivered as well — A2A 1.0 (HTTP/SSE binding, streaming, durable push notifications, interop with the reference SDK), remote delegation, the PostgreSQL store with multi-worker operation, upgrades, audit retention, quotas, observability and a container image with Kubernetes/OpenShift manifests — and the [project reviews](docs/review/2026-11-06-deep-review.md) track what is still open. The project is [Apache-2.0 licensed](LICENSE) and uses [DCO](CONTRIBUTING.md), checked on pull requests by CI. Vulnerabilities: [SECURITY.md](SECURITY.md). No API stability or production readiness claims are made.

Tests: `pnpm check`

## Privacy

The skills collect nothing and make no network requests of their own. See the [privacy policy](PRIVACY.md).
