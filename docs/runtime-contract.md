# Agent task lifecycle, durability and version compatibility

**Status:** proposed contract design, **revision 14 (2026-12-25)**. Revision 14 (FIX-101, FIX-102, FIX-103, FIX-104) is about what a handler does through its context. Its calls wait while the store cannot answer, and that time does not count against `maxActivationMs`; the activation is over only when those of its calls that have an effect have ended; an attempt that fails gives back the inbox entries it was shown; and a failing call that nobody awaits does not end the process. `compact` leaves a remote child that its parent may still ask about or wait for (FIX-108). Revision 13 (FIX-093, FIX-094, FIX-095, FIX-099) says what a worker does while the store cannot answer, as in a database restart or a failover: it keeps the work it holds, writes finished results once the store is back, and does not take the leases of other workers for lost because nobody could renew them. It also gives the `wakeReason` to every attempt of an activation that a wake-up started, has a store run a transaction that conflicted again whatever its callback made of the error, and takes the place in the pool from a handler that ignores the loss of its lease or of its authority. Revision 12 (FIX-089) says what a worker does while another process holds the store's write lock: it waits for a bounded time without stopping its event loop, and the store reports the end of that time, like every other failure of its own, as a typed error. Revision 11 (FIX-083) makes `compact` remove open inbox entries written before the indexed `pending` field existed once they were acknowledged before the window, as it does for newer ones; such an entry the briefing would still show (neither acknowledged nor presented at its current revision) is kept. Revision 10 (FIX-086) bounds the timer settings of `start()`: `intervalMs` is an integer in [1, 2^31-1] (`InvalidConfiguration` otherwise), and a `drainMs` above 2^31-1 ms waits that long, because a Node.js timer shortens a longer delay to 1 ms. Revision 9 (FEAT-072) lets a worker hand its running executions over at shutdown. Revision 8 (FEAT-070) makes the open children of a task that is cancelled or fails end with it (T10 for children that are not running, a cancel request for running ones; [Agent v1](contracts/agent-v1.md) revision 15). Revision 7 (FIX-056) fails a completed disposition whose output cannot be serialized as JSON once, with `SchemaViolation` (T8). Revision 6 (FIX-051) gives the lease heartbeat a timer of its own, independent of the scheduler tick. Revision 5 (FEAT-028.3) adds instance upgrade/rollback, checkpoint codecs and store schema evolution. Revision 4 (FEAT-028.2) specifies several workers sharing one store. Revision 3 (FEAT-022) adds the T6 gate-deferral case, records the implemented ADR-0024 gate and the checkpoint size bound. Revision 2 replaces the prose state sketches with explicit transition tables, adopts the *one execution per activation* model ([ADR-0018](adr/0018-execution-per-activation.md)), and fixes the retry ambiguity. This document is the **single authoritative source** for lifecycle states and edges; other documents link here instead of restating them.

Adapted from langgraph-flows' fixed FlowRun transition rules, async-first run semantics and version-pinned durable execution. It does **not** copy the Flow type system.

## Lifecycle authority

- Only the **TaskService/AgentRuntime** applies transitions. Handlers return a disposition; tools, transports, the inbox and conversational code never write lifecycle state.
- Every transition is a compare-and-swap on the entity `revision` (monotonic integer). A transition whose expected revision is stale fails with `StaleRevision` and has no side effects.
- Every applied transition emits exactly one committed lifecycle event (via the outbox) carrying the new revision.
- Any edge not listed in the tables below is illegal and fails with `InvalidState`. Error codes are defined in [Errors v1](contracts/errors-v1.md).

## Four lifecycles

```mermaid
stateDiagram-v2
  direction LR
  [*] --> created: delegate accepted
  created --> assigned: instance bound
  assigned --> running: execution leased
  running --> waiting: handler yielded
  waiting --> assigned: wake-up fired
  running --> assigned: retryable attempt failure / lease lost
  running --> completed
  running --> failed
  created --> failed
  waiting --> failed
  assigned --> failed
  created --> cancelled
  assigned --> cancelled
  running --> cancelled
  waiting --> cancelled
  completed --> [*]
  failed --> [*]
  cancelled --> [*]
```

### 1. DelegatedTask

| # | From | To | Trigger | Guard / effect |
|---|---|---|---|---|
| T1 | — | `created` | `delegate` accepted | Authorization, schema, capability resolution and idempotency check pass; version snapshot persisted |
| T2 | `created` | `assigned` | Instance bound | Target instance `available` (or created on demand); execution queued |
| T3 | `assigned` | `running` | Execution leased | Pool granted a lease; execution moves to `running` |
| T4 | `running` | `waiting` | Handler returned `waiting` | Checkpoint **and** wake-up registration committed in the same transaction **before** the lease is released |
| T5 | `waiting` | `assigned` | Wake-up fired | Wake-up registration consumed atomically (dedup); new execution queued with `trigger: "resume"` |
| T6 | `running` | `assigned` | Attempt failed `retryable: true`, handler threw, or lease lost | `attempt < retryPolicy.maxAttempts`; backoff per `retryPolicy`; new execution queued with same `activation`, `attempt + 1` |
| T6 (gate) | `running` | `assigned` | A protected effect was refused with `AuthorityExpired` or `PolicyDecisionUnavailable` | Not a handler failure: `attempt` unchanged and not counted against `maxAttempts`; new execution queued; the ADR-0024 gate holds it until a fresh decision (policy outage) or reauthorization (lost grant) |
| T7 | `running` | `completed` | Handler returned `completed` | Output validated against `outputSchema` |
| T8 | `running` | `failed` | Handler returned `failed` non-retryable, attempts exhausted, output invalid, or `IncompatibleVersion` | Typed failure recorded |
| T9 | `created`, `assigned`, `waiting` | `failed` | Task deadline passed (also while `waiting`: the deadline is a due time of the wake-up registration, outcome `Timeout`); wake-up `timeoutAt` passed with `onTimeout: "fail"`; awaited human action expired with `onExpiry: "fail-task"`; `budget.maxActivations` spent when a wake-up would start the next activation (outcome `BudgetExceeded`) | Queued execution aborted (E7); registrations revoked |
| T10 | `created`, `assigned`, `waiting` | `cancelled` | `cancel`, instance retired with `force`, or the parent task was cancelled or failed (FEAT-070) | Queued execution aborted (E7); registrations and event subscriptions revoked |
| T11 | `running` | `cancelled` | `cancel` | `cancelRequestedAt` set and `AbortSignal` fired first; transition applies when the execution ends **or** `cancelGracePeriod` (runtime setting, default 30 s) expires; the execution is then fenced as `lost` (E8) |

**Operational limits (D-05):** every bound above (pool size, lease, cancel grace, execution history, checkpoint size, PDP timeout, delegation depth and fan-out, mailbox size, gate retry) is one validated `RuntimeLimits` value (`packages/runtime/src/limits.ts`, defaults in `DEFAULT_LIMITS`); invalid values fail at startup with `InvalidConfiguration` naming the field.

**Leases, back-pressure and compaction (M2-01, FEAT-027.4):** a worker renews the lease of every execution it is still running (heartbeat), so other workers recover only executions whose worker stopped. The heartbeat runs on every scheduler tick and, in a started worker (`LocalApp.start`), also on a timer of its own every `heartbeatMs` (default a third of `leaseMs`, always below it) from the start until the stop function has seen the last running execution settle (revision 6, FIX-051). A tick that takes longer than a lease (a slow sweep, drain or policy decision) and a shutdown that waits for long work therefore do not make a live execution look lost; only a worker that really stopped renewing (crashed, frozen, cut off from a store that others still reach) is recovered, and its late result is fenced by the lease epoch as before. A host that drives `runtime.tick()` itself instead of `start()` must tick more often than `leaseMs`. **Shutdown (revision 9, FEAT-072):** the stop function of `start()` waits for running executions without bound, or with `stop({ drainMs })` for at most `drainMs` (at most 2^31-1 ms, the longest delay a timer keeps; revision 10); what is still running then has its handler aborted and its lease expired at once (after the heartbeat has stopped, so nothing renews it), and its late result is discarded, so another worker on the store recovers it at its next tick (E8, then T6 or T8 by the task's retry policy: the interrupted attempt counts) instead of after `leaseMs`. Before it lets go of the leases, the worker starts no more calls for its handlers and gives those with an effect that are under way up to 2 s (half a lease, if that is less) to end, now that they are aborted, and to be on record, so that the next attempt does not make them again (revision 14). While the store cannot answer there is nothing to hand over to: the failure is reported, the worker stops all the same and its leases run out by themselves; without `drainMs` the stop function also waits for results that wait for the store (revision 13). A subscription mailbox holds at most `mailboxLimit` unconsumed events (default 1000); further events are not appended for that subscription and are counted on it (`dropped`). `compact(retainMs)` removes consumed mailbox rows, dedupe records older than the window, and the standing state (published outbox rows, wake-ups, subscriptions, effects, checkpoints, executions, human actions, idempotency records, …) of tasks that ended before it, and the projections of remote tasks that ended before it unless their parent is still at work (revision 14; a parent waiting for that child and others would never have woken) ([retention table](operations.md#retention-and-compaction)); a `subscribe` on such a task ends instead of waiting. See the [scale baseline](review/2026-11-05-m2-scale-baseline.md).

**Wake-up evaluation index (FEAT-033.2):** a poll evaluates only armed registrations whose `checkAt` has passed. `checkAt` is the next timer, schedule or timeout due time; a registration with an event, human-action or child-task condition is checked once when armed, and again when what it waits for happens: a matching event is appended to its mailbox, its human action is resolved or expires, or a child (local or remote) ends. These writes set `checkAt` in their own transaction. Every `fullScanMs` (default 60 s, and on a worker's first poll) a poll evaluates every armed registration instead, so a missed signal delays a wake-up but never loses it. With 10,000 armed registrations an indexed poll takes about 3 ms on SQLite, against 300 ms for a full scan (`packages/testkit/test/benchmarks.test.ts`).

**Several workers on one store (M3-02, FEAT-028.2):** any number of runtimes (`workerId`, default random) may share a store whose transactions are serializable (SQLite file, PostgreSQL — [ADR-0028](adr/0028-postgresql-store-adapter.md)). Correctness rests only on the store: E2/E3 is a compare-and-swap on the queued execution, so exactly one worker leases it; the lease epoch fences every later write. On each heartbeat a worker also (a) aborts a handler whose execution another worker already recovered (signal reason `StaleRevision`; the late result is discarded), and (b) starts the cooperative cancel (T11 path) for a task whose `cancelRequestedAt` was set through another worker. Dispatch order is round-robin across tenants, oldest first within a tenant, so one tenant's backlog cannot starve another's; `maxConcurrentExecutions` per tenant is counted inside the lease transaction across all workers. Each worker's `poolSize` remains its own back-pressure. Transaction callbacks may be re-run by the store after a serialization conflict and touch only the store. The store decides that by the statement that conflicted, not by the error the callback made of it, so a callback that wraps the error, as an audit write does, or carries on after it is re-run all the same (FIX-094). A transaction that finds the store's write lock taken by another process waits for it for at most the adapter's `lockTimeoutMs` and then fails with the retryable `Timeout`; the wait must not stop the worker's event loop, on which its lease heartbeat runs, and it should end within `leaseMs` (60 s; the SQLite adapter waits 30 s by default). A store reports its own failures as Errors v1 codes, never as raw driver errors. Verified by `packages/testkit/test/multi-worker.test.ts` (in-process workers on SQLite and PGlite, and three worker processes on one SQLite file). Wake-up firing is a compare-and-swap on the registration, so concurrent schedulers fire it once; the outbox relay keeps its leader lease (`relay.relayId`): only the leader delivers events to consumers with shared effects (inbox projection) and marks them published, while every worker follows the outbox by `seq` to wake its own `subscribe` streams (FEAT-032.5). Without a lease every worker's relay delivers and marks the same rows, which is correct (at-least-once) but costs retried conflicts. A `CachingPolicyDecisionPoint` with `shared: { store }` applies revocations recorded through any worker within `syncMs` (FEAT-033.1); without `shared`, other workers' cached allows last until `ttlMs`. Not covered: the revocation abort signal is per worker (other workers refuse the next protected effect instead).

**Bounded state (R-37):** a `waiting` disposition whose serialized checkpoint exceeds the runtime's `maxCheckpointBytes` (default 64 KiB) is refused as `SchemaViolation` (`reason: checkpointTooLarge`) and the task fails; execution history keeps the last `keepExecutions` (default 20) finished executions per task (AC-20).

**Payload bounds (FEAT-040.2):** besides the checkpoint, the runtime refuses a task input over `maxInputBytes` (1 MiB; `SchemaViolation` at acceptance), fails a task whose output exceeds `maxOutputBytes` (1 MiB; T8 `SchemaViolation`) or cannot be serialized as JSON at all (a BigInt, a cycle: T8 `SchemaViolation`, the handler is not run again; revision 7), refuses an inbound event payload over `maxEventBytes` (256 KiB) and a human-action prompt over `maxPromptBytes` (16 KiB). Sizes are the UTF-8 length of the JSON serialization; the limits are set with `createLocalApp({ limits })` and validated at start.

**Failures and retries:** a handler that throws is retried by the task's retry policy when the error is retryable by the Errors v1 catalog; an unclassified error (anything that is not an `AgentropyError`) and `Internal` are treated as retryable too, because a bug or a transient infrastructure fault may pass on the next attempt, and become `Internal` without their message leaving the runtime. Non-retryable codes (`SchemaViolation`, `PermissionDenied`, …) fail the task at once (T8).

**Cron wake-ups:** `schedule` conditions use five-field UTC cron (`minute hour day-of-month month day-of-week`, lists, ranges and steps). When both day-of-month and day-of-week are restricted, **both** must match (an AND); classic Vixie cron ORs them, so write one of the two as `*` if you port a crontab. Other time zones are `UnsupportedOperation`.

**Instants (FEAT-038.3):** a delegation `deadline`, a `timer.at`, a wake-up `timeoutAt` and a human action's `dueAt` must be ISO-8601 instants with an explicit time zone (`2026-11-06T09:00:00+02:00`, `…Z`); the runtime stores them as UTC `toISOString()` text, because the scheduler compares them as strings. Free text or a time without a zone is `SchemaViolation` (at acceptance, or the task fails when the waiting disposition is applied).

**Failures stay inside the pool (FEAT-037.2):** an activation that runs longer than `maxActivationMs` (default 10 minutes) has its `AbortSignal` fire with `Timeout`; a handler that has not returned within `cancelGraceMs` is fenced like a lost lease (E8, then T6 retry or T8 by the task's retry policy) and its late result is discarded. That also ends a handler that has ignored an earlier signal, such as the revocation of its authority; one that ignores the loss of its lease has nothing left to write and gives its place in the pool back after `cancelGraceMs` (revision 13, FIX-099). The calls with an effect that a handler leaves behind when it returns belong to its activation, and to this time ([Agent v1](contracts/agent-v1.md#the-end-of-an-activation-revision-18) revision 18). A call that fails without being awaited is contained as well (revision 14, FIX-104): Node.js would end the process, and with it every other execution of the worker. A disposition that cannot be written for another reason than an outage of the store (next paragraph) is tried three times, then reported (`onError`, `agentropy.scheduler.errors`) and left to lease expiry, which recovers the execution; background cancel and timeout fences are contained the same way, so one failing execution never ends the process. A wake-up poll sweep that throws (the workflow engine's poll, the remote projection sync, human-action expiry) is contained too (FIX-052): it is counted as `agentropy.scheduler.errors` (code only), handed to `onError`, and the poll carries on with the remaining sweeps and fires the wake-ups that are due, so an unreachable peer cannot hold back an unrelated timer.

**While the store cannot answer (revision 13, FIX-093):** a database restart, a failover or a network that is cut is not a failure of the work in hand. The store reports it as `ProviderUnavailable` or `Timeout`, and an audit write passes it on as the cause of `AuditCommitUnavailable`; a store that has been closed (`reason: "closed"`) is not coming back and does not count. During such an outage a worker

- keeps the disposition of every handler that returns and writes it once the store answers. It tries again after 50 ms, then at growing intervals of at most 1 s, or a quarter of `leaseMs` if that is less. Until then the execution keeps its place in the pool. The wait is reported once, not at every try (`onError`, `agentropy.scheduler.errors`);
- waits in the same way when it loads what a leased execution starts with (checkpoint and wake reason), so the outage costs no attempt. An execution whose lease was committed although the answer was lost with the connection is started as the attempt it is, also when the commit comes through only later, and once, also when ticks overlap. If another worker has recovered it by then it is not started, and if its task has been cancelled it ends there;
- makes the calls of its handlers wait too (revision 14, FIX-103). `capabilities.invoke`, `progress.report` and the reads of `skills` are made again at the same intervals until the store answers or the handler's signal fires. Each has its effect once, whether the outage kept the transaction from starting, failed its audit write or swallowed only its answer. Grant and policy are asked again at every try. What a call has done outside the store (a tool, a workflow engine, a model, a peer) is not done again but written down once the store is back, also if the handler has been stopped by then; the worker does not end the execution before that. Only a record that the store refuses for 5 s while it takes other writes is given up, and reported with the step it belongs to ([Agent v1](contracts/agent-v1.md#idempotent-side-effects)): otherwise a task whose tool returned something that cannot be written could not be stopped. This holds for failures that the store's adapter marks as its own (`kind: "store"`, [Errors v1](contracts/errors-v1.md)) and for operations that their provider declares repeatable ([Capability v1](contracts/capability-v1.md#calls-while-the-store-is-away-revision-17)). Any other failure goes to the handler, and if that fails, the task's retry policy decides;
- counts only the time in which the handler or a call it has started is running against `maxActivationMs` and `cancelGraceMs`: a handler that has returned is not fenced because its result has to wait. The time in which the worker's heartbeat gets no answer from the store does not count against `maxActivationMs` either, whether its requests fail or hang (revision 14). A call that keeps failing although the heartbeat gets through does, so it ends with the activation.

After an outage a worker leaves the leases of other workers alone when they run out, because their owners could not renew them either: each until it has gone without a renewal for one `leaseMs` in which the store answered. A lease that is renewed or taken after the outage is an ordinary one again, so the next outage gives it its full time once more. A time in which the store failed counts for a tenth of `leaseMs` at most, so a store that fails again and again delays recovery but does not prevent it. A worker that crashed during the outage is therefore recovered up to one `leaseMs` later than usual. A lease under the worker's own `workerId` that it is not running is left over from before a restart and is recovered at once.

A commit whose answer is lost may have succeeded. The next try then finds the execution settled and stops there, so a result is never applied twice. Two things stay as they were: a worker that alone is cut off, while the others still reach the store, loses its leases when they expire; and a worker that starts after an outage does not know of it and recovers expired leases at once.

**Counters:** `activation` is 1 for the first execution and increments on each wake-up (T5); `attempt` starts at 1 per activation and increments on each T6. A retry is not a new activation.

**Retry policy:** `AgentDefinition.retryPolicy` (`maxAttempts`, default 3; `backoff` exponential from 1 s, max 5 min), overridable downward per delegation. A thrown exception is treated as `retryable: true`; a returned `failed` disposition decides for itself.

`completed`, `failed`, `cancelled` are terminal. **Retrying a terminal task creates a new task** with `retryOf: <taskId>`; terminal tasks are never reopened. Execution-level recovery (T6) happens inside the same non-terminal task.

`cancel` on a `running` task is a request, not an instant state: the task stays `running` with `cancelRequestedAt` until T11. Cancellation never claims rollback of committed external effects.

### 2. Execution (one per run)

An Execution is a single run of a handler for a task: initial start, each wake-up and each retry each create a **new** Execution, identified by its `activation` and `attempt` counters. Executions are short-lived and always end in a terminal state; long waits live on the task, not on an execution. See [ADR-0018](adr/0018-execution-per-activation.md).

| # | From | To | Trigger | Guard / effect |
|---|---|---|---|---|
| E1 | — | `queued` | Task T2/T5/T6 | `trigger`: `delegation` \| `resume` \| `retry` |
| E2 | `queued` | `leased` | Pool grant | Lease with `epoch` (fencing token) recorded |
| E3 | `leased` | `running` | Handler invoked | Lease epoch matches |
| E4 | `running` | `succeeded` | Disposition `completed` | Applied together with T7 |
| E5 | `running` | `yielded` | Disposition `waiting` | Applied together with T4 |
| E6 | `running` | `failed` | Disposition `failed` or handler threw | Applied together with T6 or T8 |
| E7 | `queued`, `leased` | `aborted` | Task left a runnable state (T9, T10) before the handler started | No handler involvement |
| E7b | `running` | `aborted` | Cancel requested and handler returned after observing `AbortSignal` | Applied together with T11; any returned disposition is discarded |
| E8 | `leased`, `running` | `lost` | Lease expired, worker crashed, or `cancelGracePeriod` expired | Any later write carrying the old epoch is rejected (`StaleRevision`) |

Terminal: `succeeded`, `yielded`, `failed`, `aborted`, `lost`.

### 3. AgentInstance

| From | To | Trigger | Effect |
|---|---|---|---|
| — | `available` | Instance created | Effective capability snapshot persisted |
| `available` | `suspended` | Operator/owner suspend | New delegations fail `InstanceUnavailable`; due wake-ups are **deferred**, not dropped |
| `suspended` | `available` | Resume | Deferred wake-ups fire |
| `available`, `suspended` | `retired` | Retire | Without `force`: fails `InvalidState` while non-terminal tasks exist. With `force`: cancels them (T10/T11). History retained |

The earlier `registered` state is removed: registration applies to **definitions**, not instances.

### 4. HumanActionRequest

`pending → claimed → resolved | expired | revoked`, `pending → resolved | expired | revoked`, `claimed → pending` (claim released or expired). Full rules in [human actions](human-actions.md).

## Security wait and policy recovery — ADR-0024 accepted alignment (2026-11-04)

**This note aligns ADR-0021 with the existing v1 lifecycle; it does not introduce a new state or transition.** `authorization-blocked`, `policy-waiting`, and `revocation-blocked` are **reason classifications**, not valid persisted `DelegatedTask.status` values. The only appropriate existing non-terminal durable wait state is `waiting`, reached through T4 when a running handler safely yields with a checkpoint and an armed wake-up. A retryable PDP outage is not itself proof that a business task failed.

- **Before T1 acceptance:** lack of authenticated/authorized acceptance is a typed refusal; no task is created. A request rejected before acceptance is not inserted into `waiting`.
- **Already `running`:** where the runtime can safely suspend *before any protected effect is dispatched*, handler/runtime yields through T4 with a redacted `waitingOn` reason and an authorized policy/reauthorization wake-up. T4 still requires the atomic checkpoint + wake registration. A revocation during an already-dispatched external effect cannot be treated as an immediate yield; reconcile confirmed/unknown effect outcome and apply cooperative cancellation when supported.
- **Already `created`/`assigned`/`waiting`:** do not invent direct T4 edges. Guard starting the next execution; if authorization cannot be established, keep pending work durably and use an existing deferred wake-up/scheduling mechanism. **Accepted ADR-0024** resolves the design direction: use a durable, non-lifecycle activation-eligibility gate with an eligibility time, classified block reason and revision/fencing checks, retaining the task status (`created`/`assigned`) without issuing an execution lease. A PDP outage schedules bounded backoff; revoked/expired grants wait for independently authorized renewal. ADR-0024 now specifies a minimal scheduler-owned gate shape (`gateRevision`, `taskRevision`, `reason`, optional `nextCheckAt`, opaque `grantRef`) and atomic eligibility/lease checks. Implemented in FEAT-022.2 (`packages/runtime/src/runtime.ts`, store collection `gates`) and verified by `packages/testkit/test/security.test.ts` (SEC-01/02): persistence across restart, bounded retries, CAS between schedulers, cancel and deadline while gated, reauthorization with a fresh policy decision. A failed grant must never be converted into a successful task completion.
- **On recovery:** only T5 or the defined runnable route can resume, with fresh principal/delegation/policy validation at sensitive boundaries, idempotent step keys and explicit audit. Scope/expiry revocation cannot be bypassed by the pinned version/configuration snapshot.
- **Timeout/terminal disposition:** use existing T9 or an authorized cancel path only when its stated guards actually apply. A policy wait does not silently create a new terminal edge. Alert/operator handling and maximum waiting time are configurable subject to governance.

A same-fingerprint idempotency replay may reveal only the original outcome to a currently authorized requester; it does **not** grant authority to repeat a side effect or authorize access after revocation. For details see [ADR-0021](adr/0021-delegated-authorization.md) and the [security review](review/2026-11-04-security-governance-closeout.md).

## Operation guards

Guards are evaluated **before** any adapter is invoked, in this order:

1. **Authenticate** (`Unauthenticated`) → 2. **authorize** incl. tenant and grant (`PermissionDenied`, `TenantMismatch`, `AuthorityExpired`; invisible targets → `NotFound`) → 3. **schema** (`SchemaViolation`) → 4. **idempotency replay**: a known key with the same fingerprint returns the stored result immediately; a different fingerprint fails `IdempotencyConflict` → 5. **entity state** (`InvalidState`, `InstanceUnavailable`, human-action state) → 6. **capability/guarantee/route** → 7. **limits** (depth, fan-out, quota).

Replay before state means a retry of an already-accepted request always gets its original answer, even if state or configuration changed since. A missing capability never degrades to a no-op.

| Operation | Allowed task states | Required capability / guarantee | Typed refusals |
|---|---|---|---|
| `delegate` | n/a (creates) | Target resolves; required guarantees available | `Unauthenticated`, `PermissionDenied`, `TenantMismatch`, `AuthorityExpired`, `NotFound`, `SchemaViolation`, `IdempotencyConflict`, `InstanceUnavailable`, `CapabilityUnavailable`, `GuaranteeUnavailable`, `NoCompatibleRoute`, `DelegationDepthExceeded`, `FanOutExceeded`, `QuotaExceeded` |
| `getTask` | any | Read authorization | `PermissionDenied`, `NotFound` |
| `getResult` | `completed` | Read authorization | `NotReady` (non-terminal), `TaskFailed`/`TaskCancelled` (terminal, with outcome) |
| `cancel` | `created`, `assigned`, `running`, `waiting` | Cancellable (all v1 tasks are; downstream stop is best-effort) | `InvalidState` on terminal |
| `provideHumanInput` | Checked on the **request**, not the task: request `pending`/`claimed` accepts; request `resolved` with the same decision fingerprint returns the original outcome (no-op); different decision → `ActionConflict`. Task must still be `waiting` on it to resume | `human-input` capability | `NotAssignee`, `StaleRevision`, `ActionConflict`, `ActionExpired`, `ActionRevoked` |
| `pause` / `resume` | **Not in v1.** Instance-level `suspend` covers the POC need | — | `UnsupportedOperation` |
| `retry` | `failed`, `cancelled` | Retry policy permits | `InvalidState`; creates a new task |

## Event subscriptions (no lost events between activations)

An `event-handling.subscribe` call creates a **durable per-task subscription** (persisted, survives restart) that outlives individual wake-ups. Matching events are appended to the task's **event mailbox** in the same transaction that records the inbound event, whether or not the task is currently waiting. A `{ kind: "event" }` wake-up condition fires as soon as the mailbox holds an unconsumed matching event — immediately at T4 if one arrived while the task was running. Each resume consumes exactly the **oldest** pending event (delivered inline in `wakeReason.payload`, to every attempt of that activation). Duplicate deliveries of the same inbound event ID are dropped at append time. Subscriptions are revoked on any terminal transition or `unsubscribe`.

## Async-first result

`delegate` returns a `TaskHandle` after validation and durable acceptance, never the final result. A transport timeout leaves acceptance **unknown**; the caller resolves it by re-sending the same request with the same idempotency key (returns the original handle) or by `getTaskByIdempotencyKey`. `executeAndWait(timeout)` is a client-side convenience over `delegate` + subscribe/poll; on timeout it returns the handle, not an error, and the task continues.

## Durability levels

A runtime/provider declares exactly one level per [Capability v1](contracts/capability-v1.md#guarantees):

| Level | What survives a process restart | Allowed for |
|---|---|---|
| `none` | Nothing. Restart loses accepted tasks; `getTask` returns `NotFound` | Tests, ephemeral helpers; must be disclosed on the handle |
| `durable-acceptance` | Accepted task record and its input | Immediate tasks that may be re-run from scratch |
| `durable-execution` | Task, checkpoints, wake-up registrations, outbox, version snapshot | `waiting`, monitoring, approvals — anything that outlives one activation |

A definition requiring `durable-execution` cannot be bound to a weaker runtime (`GuaranteeUnavailable`). Side effects may repeat after a crash; [step keys](contracts/agent-v1.md#idempotent-side-effects) make them idempotent.

## Version pinning and upgrade

On acceptance (T1), snapshot **definition version, profile version, exact capability contract versions, provider id/version, input schema version and policy version**, plus (Agent v1 revision 7) the implementation binding, tool pins and skill pins — all recorded as one [`AcceptanceSnapshot`](contracts/agent-v1.md#acceptance-snapshot-revision-7). Each new Execution of the task runs against the snapshot. Instances may adopt newer definitions for **future** tasks only. If the runtime cannot load a compatible handler for a snapshot (removed version, incompatible checkpoint codec), the execution fails with `IncompatibleVersion` and the task follows T8 — never a silent upgrade. Replay-based providers additionally need worker version routing; pinning a string does not guarantee replay safety.

**Upgrades (revision 5, [ADR-0029](adr/0029-upgrades-and-version-migration.md)):** `upgradeInstance` moves an instance to another registered version of its definition for future tasks only (audited `instance.upgrade`, compare-and-swap on the instance revision); rollback is the same call with an earlier version. `versionsInUse` shows when a version has no live instances or non-terminal tasks left. Checkpoints carry the writing handler's codec version; an older checkpoint is passed through `checkpointCodec.upgrade`, and a missing or failing upgrade, or a newer checkpoint, fails the activation with `IncompatibleVersion` (T8). Store adapters add missing collections and index columns on start and backfill them; a newer database schema is refused. Verified by `packages/testkit/test/upgrades.test.ts`.

## Required contract tests

- Every legal edge in each table, and a generated test that every *unlisted* edge is rejected with `InvalidState`.
- Guard ordering: unauthorized + invalid state reports `PermissionDenied`, not `InvalidState` (no state leakage).
- Acceptance, unknown-acceptance by idempotency key, `getResult` before completion.
- Crash while `waiting`; crash while `running` (T6 via E8); stale-epoch write rejected after lease loss.
- A started worker whose tick is blocked longer than `leaseMs`, or that is stopping, keeps its leases: no other worker recovers its running execution (revision 6).
- A store that goes away while a handler runs, when it returns, while its result is written, while a lease is taken or while a handler is being fenced: the task ends in the same attempt once the store is back, also when the outage outlasts `leaseMs` (revision 13).
- After an outage the expired lease of another worker is recovered only after one more `leaseMs` of a store that answers, after every outage again if it was renewed in between, and at once by a worker that saw no outage (revision 13).
- Answers that are lost with the connection, commits that land after that and ticks that overlap: every execution starts once, as the attempt it is, unless another worker has recovered it (revision 13).
- A handler that ignores its signal after its lease was lost or its authority revoked gives its place in the pool back (revision 13).
- Every attempt of an activation that a wake-up started gets its `wakeReason` (revision 13).
- A store that goes away at any transaction of any operation that a handler can call, with the transaction refused, its audit write failed or its answer lost: the call returns once the store is back, and what is stored, and what happened outside the store, is the same as without the outage (revision 14).
- A step with an effect whose attempt fails after it, or while it is under way, is not made again by the next attempt, here or in the worker that takes over at a shutdown (revision 14).
- The inbox entries that a failed attempt or turn was shown are shown again (revision 14).
- Duplicate wake-up delivery consumes the registration once (T5); events published while the task is `running` are delivered on the next activation, in order.
- Cancel during `running` with a handler that ignores abort → grace expiry → `lost` + `cancelled`.
- V1 task waiting across a V2 definition rollout; removed V1 handler → `IncompatibleVersion`.
- `durability: none` task discloses loss after restart.
