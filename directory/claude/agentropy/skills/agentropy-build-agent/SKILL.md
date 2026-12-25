---
name: agentropy-build-agent
description: Build a durable agent or application on the Agentropy TypeScript framework. Use when the user wants to write an Agentropy agent handler, create a local app, define agents, delegate tasks, wait on timers, events or human approvals, give agents tools or Agent Skills, or test an Agentropy agent offline.
license: Apache-2.0
compatibility: Node.js 24 or newer. The Agentropy packages are published as 0.x releases. The documents, examples and scripts named here are in a checkout of the agentropy repository, which brings its own tooling.
metadata:
  project: agentropy
  audience: application-developers
---

# Build an agent on Agentropy

An Agentropy agent is a **handler**. It gets an invocation and returns a **disposition**. A task survives restarts because a waiting disposition stores its checkpoint and wake-up in the same transaction. Read `docs/quickstart.md` in the repository for the long form. `packages/examples/src/quickstart.ts` is the runnable version, and CI runs it.

## 1. Write the handler

```ts
// Import the Agent type from the core package (packages/core), by its workspace name.

const reminder: Agent<{ message: string; delayMs: number }> = {
  handle: async (inv) => {
    if (inv.activation === 1) {
      const at = new Date(Date.now() + inv.input.delayMs).toISOString();
      return { kind: 'waiting', wakeup: { anyOf: [{ kind: 'timer', at }] }, checkpoint: { scheduledFor: at } };
    }
    return { kind: 'completed', output: { reminder: inv.input.message } };
  },
};
```

- Dispositions are `completed`, `failed` and `waiting`. Waiting carries a wake-up condition and a checkpoint.
- Wake-ups are timers, events, child tasks, human actions and schedules. A waiting task holds no worker.
- Instants (timers, deadlines) must be ISO-8601 with a zone. Local times without a zone are rejected.
- The same code runs again: an attempt that fails is followed by another one, and a waiting task is activated anew. Give every effect (`capabilities.invoke(capability, operation, input, { stepKey })`) a step key of its own. It names one effect of the whole task: asked for again, it returns the first result and does nothing, and a different request under it fails with `IdempotencyConflict`. An agent that acts on every event or every day therefore puts `inv.wakeReason.eventId`, `inv.wakeReason.firedAt` or `inv.activation` into the key, never the time of the current run.
- Await every call, for example with `Promise.all`. A call that a handler leaves behind holds up the next attempt until it ends, and a promise derived from one (`call.then(...)`) that rejects unhandled ends the process.
- Honor `ctx.signal` (abort) in long work. `limits.maxActivationMs` (default 10 min) fences a handler that ignores it.
- Outcomes: unclassified errors and `Internal` are retried with backoff. Throw an `AgentropyError` with a specific code when a failure is final.

## 2. Create the app, instance and task

```ts
// Import createLocalApp from the runtime package and SqliteStore from the SQLite store package
// (packages/runtime, packages/store-sqlite), each by its workspace name.

const app = createLocalApp({ store: new SqliteStore({ path: './app.db' }), pdp: myPolicy });
app.define(definition('reminder'), reminder);
const instance = await app.createInstance({ definition: { id: 'reminder', version: '1.0.0' }, ownerId: 'alice', idempotencyKey: 'my-reminder' }, alice);
const task = await app.delegate({ target: { instanceId: instance.id }, input: { message: 'stand-up', delayMs: 200 }, idempotencyKey: 'reminder-1', correlationId: 'demo' }, alice);
const stop = app.start(250);              // scheduler loop: wake-ups, dispatch, outbox relay
const output = await app.getResult(task.taskId, alice);
await stop();
```

Rules that are easy to get wrong:

- **Policy is mandatory.** There is no allow-all default. Supply a `PolicyDecisionPoint`. `packages/examples/src/common.ts` has `SameTenantPolicy` and a `definition()` helper that fills defaults.
- **Callers are `TrustedPrincipal`s** that your transport has already authenticated. Never build one from request data you did not verify.
- **Every write takes an idempotency key.** Repeating a call with the same key returns the same instance or task.
- **Store choice:** `SqliteStore` for one host. `PostgresStore` when workers on several hosts share a database (it needs `pg`). `MemoryStore` loses everything on exit and is only for tests.
- **Limits:** input, output, event and prompt sizes are bounded (`RuntimeLimits`: `maxInputBytes`, `maxOutputBytes` 1 MiB, `maxEventBytes` 256 KiB, `maxPromptBytes` 16 KiB). Oversized output fails the task.
- **Side effects** need an idempotency key or reconciliation. The runtime records what a step has returned and does not repeat it, but a crash between the effect and its record does: at-least-once delivery, never exactly-once.

## 3. Add capabilities

| Need | Use | Read |
|---|---|---|
| Human approval | request a human action and wait on it | `docs/human-actions.md`, the `example:expense-approval` script |
| React to events over time | event wake-ups and subscriptions | the `example:price-watch` script |
| Tools (including MCP servers) | `McpToolProvider` plus the tool executor, which applies policy and audit. Declare `effect: 'read'` for a tool that only reads: it is called every time, and the others once per step key. `tool-use.call` wants a step key for both | `docs/contracts/tool-v1.md` |
| Model calls | the `reasoning` capability, optionally `routedReasoning` for residency and data-class routing | `docs/contracts/capability-v1.md` |
| Memory across tasks | the `memory` capability, enabled with `createLocalApp({ ..., memory: {} })`: `remember`, `recall` and `forget`. Tag entries by the person they are about, so that they can be forgotten together, and treat recalled text as untrusted | `docs/contracts/capability-v1.md` |
| Agent Skills | `createLocalApp({ ..., skills: { registry } })` with an `InMemorySkillRegistry`, then `skills: [{ id, versionRange }]` in the definition. The handler reads `ctx.skills` | `docs/contracts/skill-v1.md` |
| Workflow engines | a `WorkflowEngine` adapter such as Conductor; `workflow.start` is journaled by step key | `docs/conformance-kit.md` |
| Remote agents | A2A, see the `agentropy-a2a` skill | `docs/contracts/communication-v1.md` |

## 4. Test offline

- Use `FakeClock` from the testkit package and `await app.runUntilIdle()` instead of real timers and `app.start()`.
- `blockNetwork()` from the testkit makes accidental outbound calls fail. Live suites opt in with `allowNetwork([...])`.
- Writing a new store, communication provider or workflow adapter? Run the shared suites (`defineStoreConformance`, `defineCommunicationConformance`, `defineWorkflowEngineConformance`) against it. See `docs/conformance-kit.md`.
- Test crash recovery for anything stateful: stop the app mid-task, reopen the store, and check the task resumes from its checkpoint with no duplicate side effect.

## Before calling it done

Run your project's own checks. In a checkout of the agentropy repository that is the `check` script (lint, typecheck, tests, format check, API index check), and the `docs:api` script regenerates the API index when you added or changed an exported symbol.
