/**
 * AgentRuntime and bounded in-process pool (runtime contract §1–2, ADR-0018): one execution per activation,
 * leases with epochs (fencing), disposition mapping, retries with backoff, cooperative cancel with a grace
 * period, lease-expiry recovery. Wake-up firing (T5) is owned by the scheduler/event layer.
 */
import {
  AgentropyError,
  EXECUTION_MACHINE,
  nextOccurrence,
  assertTransition,
  enforcePolicy,
  isAgentropyError,
  normalizeInstant,
  toAgentropyError,
  validateAgainst,
  type AgentContext,
  type AgentDisposition,
  type CheckpointCodec,
  type AgentInvocation,
  type CapabilityAccess,
  type CapabilityProvider,
  type SkillAccess,
  type StoreTx,
  type StoredDocument,
  type TelemetrySpan,
  METRICS,
  SPANS,
  type TrustedPrincipal,
  type WakeReason,
  type WakeupRequest,
} from '@agentropy/core';
import { randomUUID } from 'node:crypto';
import { recorded } from './effects.js';
import type { InMemoryImplementationProviderRegistry } from './implementation.js';
import { LeaseGrace } from './lease-grace.js';
import { DEFAULT_LIMITS } from './limits.js';
import {
  Downtime,
  hasReason,
  isConflict,
  isOutage,
  LONGEST_PAUSE_MS,
  outlastOutage,
  pause,
} from './outage.js';
import {
  DEFAULT_RETRY,
  hashKey,
  type DispatchGate,
  type StoredExecution,
  type TaskRecord,
  type TaskService,
} from './task-service.js';

export interface WakeupRecord {
  id: string;
  taskId: string;
  conditions: WakeupRequest['anyOf'];
  timeoutAt?: string;
  onTimeout: 'resume' | 'fail';
  status: 'armed' | 'fired' | 'revoked';
  /** Due time per condition (timer/schedule), aligned with `conditions`; null for non-time conditions. */
  conditionDue: (string | null)[];
  /** Earliest time-based trigger (timer, schedule or timeout), for the polling scheduler. */
  dueAt: string | null;
  /**
   * When the scheduler next evaluates it (FEAT-033.2): `dueAt`, or the time something it waits for happened
   * (`pokeWakeups`); null when only a poke can make it fire. Absent on registrations armed before the index.
   */
  checkAt?: string | null;
  /** Set by whoever fires it; delivered to the next activation. */
  reason?: WakeReason;
  /** Sanitized traceparent of the inbound event that fired it; linked from the next execution span. */
  causeTraceparent?: string;
}

export interface RuntimeOptions {
  tasks: TaskService;
  implementations: InMemoryImplementationProviderRegistry;
  /** Capability providers by provider ID (bindings in the snapshot name them). */
  capabilityProviders: ReadonlyMap<string, CapabilityProvider>;
  poolSize?: number;
  leaseMs?: number;
  cancelGraceMs?: number;
  /** Largest serialized task output; a larger one fails the task with `SchemaViolation` (default 1 MiB, FEAT-040.2). */
  maxOutputBytes?: number;
  /**
   * Longest one activation may run before it is aborted and fenced (default 10 min, FEAT-037.2). Time in which the store
   * does not answer the worker's heartbeat is not counted (FIX-103).
   */
  maxActivationMs?: number;
  /**
   * Called with every failure the pool contains instead of letting it escape as an unhandled rejection: a
   * disposition that could not be written, a cancel or timeout fence that failed, a call that a handler left behind when
   * it returned and that failed after that (FIX-104). The first failure of the store in an outage is reported too.
   * Counted as `agentropy.scheduler.errors` either way.
   */
  onError?: (error: AgentropyError) => void;
  /** Bounded execution history kept per task (R-37); older terminal executions are pruned. */
  keepExecutions?: number;
  /** The skills of a task; the signal is the handler's. */
  skills?: (task: TaskRecord, signal: AbortSignal) => SkillAccess;
  /** Outbox relay drained on every tick and when the pool goes idle (R-29). */
  relay?: { drain(): Promise<number> };
  /** ADR-0024 gate: bounded re-checks after a policy outage (default 1 s doubling to 5 min, 8 evaluations). */
  gateRetry?: { initialMs: number; maxMs: number; maxAttempts: number };
  /** A policy decision slower than this is treated as unavailable (default 5 s). */
  pdpTimeoutMs?: number;
  /** Largest serialized checkpoint a waiting disposition may store (R-37; default 64 KiB). */
  maxCheckpointBytes?: number;
  /** Identity of this worker among those sharing the store (M3-02); recorded on every lease. */
  workerId?: string;
}

type GateReason = DispatchGate['reason'];

interface Admission {
  taskRevision: number;
  gateRevision: number | null;
  grantRef?: string;
}

const notPinned = async (id: string): Promise<never> => {
  throw new AgentropyError(
    'CapabilityNotDeclared',
    `Skill ${id} is not pinned`,
  );
};
const EMPTY_SKILLS: SkillAccess = {
  list: () => [],
  instructions: notPinned,
  resource: notPinned,
};

/**
 * Fair dispatch order (M3-02): round-robin across tenants, oldest first within each tenant, so one tenant's backlog
 * cannot starve another's on a shared pool.
 */
export function fairOrder<T extends { value: { tenantId?: string } }>(
  due: T[],
): T[] {
  const queues = new Map<string, T[]>();
  for (const e of due) {
    const k = e.value.tenantId ?? '';
    const q = queues.get(k);
    if (q) q.push(e);
    else queues.set(k, [e]);
  }
  const out: T[] = [];
  for (let i = 0; out.length < due.length; i++)
    for (const q of queues.values()) if (i < q.length) out.push(q[i]!);
  return out;
}

/** Applies the handler's checkpoint codec to a stored checkpoint (FEAT-028.3); never reinterprets silently. */
export function decodeCheckpoint(
  codec: CheckpointCodec | undefined,
  data: unknown,
  storedVersion: number | undefined,
): unknown {
  if (data === undefined) return undefined;
  const current = codec?.version ?? 1;
  const stored = storedVersion ?? 1;
  if (stored === current) return data;
  const fail = (message: string) =>
    new AgentropyError('IncompatibleVersion', message, {
      details: { kind: 'checkpoint', stored, current },
    });
  if (stored > current || !codec?.upgrade)
    throw fail(
      `Checkpoint version ${stored} cannot be read by a handler at version ${current}`,
    );
  try {
    return codec.upgrade(structuredClone(data), stored);
  } catch {
    throw fail(`Checkpoint upgrade from version ${stored} failed`);
  }
}

/**
 * A grace-period sleep that does not keep the process alive: nothing awaits it except a background fence, so a
 * shutdown must not wait for it (FEAT-037.3).
 */
const sleepUnref = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms).unref());

const addMs = (iso: string, ms: number) =>
  new Date(Date.parse(iso) + ms).toISOString();

/** An execution leased by this worker, with its task. */
interface Leased {
  exec: StoredDocument<StoredExecution>;
  task: StoredDocument<TaskRecord>;
}

export class AgentRuntime {
  /** Executions handed over by `handOver`, whose late disposition is dropped. */
  private readonly abandoned = new Set<string>();
  /** Executions a tick is leasing at this moment: ticks may overlap, and a lease starts one handler. */
  private readonly taking = new Set<string>();
  /**
   * Executions whose lease may have been committed although the answer was lost with the connection, or may still be: they
   * stay here until the store shows what became of them (FIX-093).
   */
  private readonly unconfirmed = new Set<string>();
  private readonly running = new Map<
    string,
    {
      done: Promise<void>;
      release: () => void;
      controller: AbortController;
      taskId: string;
      /**
       * `running` while the handler runs, and `ending` from when it returns until the calls it has started are over: in
       * both there is something to fence. Undefined before and after.
       */
      phase?: 'running' | 'ending';
      /** Calls of the handler that have an effect and are not over. */
      calls: Set<Promise<unknown>>;
    }
  >();
  /** Which expired leases of other workers are left alone after an outage; see `recoverExpiredLeases`. */
  private readonly grace: LeaseGrace;
  /** While the leases of the running executions cannot be renewed; see `handle`. */
  private readonly downtime = new Downtime();
  private readonly o: Required<
    Omit<RuntimeOptions, 'skills' | 'relay' | 'onError'>
  > &
    Pick<RuntimeOptions, 'skills' | 'relay' | 'onError'>;

  constructor(options: RuntimeOptions) {
    this.o = {
      poolSize: 4,
      leaseMs: 60_000,
      cancelGraceMs: 30_000,
      maxActivationMs: 600_000,
      maxOutputBytes: DEFAULT_LIMITS.maxOutputBytes,
      keepExecutions: 20,
      gateRetry: { initialMs: 1_000, maxMs: 300_000, maxAttempts: 8 },
      pdpTimeoutMs: 5_000,
      maxCheckpointBytes: 64 * 1024,
      workerId: `worker-${randomUUID()}`,
      ...options,
    };
    this.grace = new LeaseGrace(this.o.leaseMs);
    this.o.tasks.onCancelRequested((taskId) => {
      for (const [execId, r] of this.running)
        if (r.taskId === taskId)
          this.guard(this.cancelRunning(execId, r.controller));
    });
  }

  /**
   * Contains a background promise (cancel or timeout fence): its failure is counted and reported, never an
   * unhandled rejection that would end the process and every other execution with it (FEAT-037.2).
   */
  private guard(work: Promise<unknown>): void {
    work.catch((err: unknown) => this.report(err));
  }

  /**
   * Repeats a store access of an execution in the pool for as long as the store cannot answer, or has given up on a
   * conflict (FIX-093): an outage must not cost a finished result, an attempt or a fence. Reported once. Ends without a
   * value as soon as `over()`; any other failure is the caller's.
   */
  private async outlast<T>(
    access: () => Promise<T>,
    over: () => boolean,
  ): Promise<T | undefined> {
    const longest = Math.min(LONGEST_PAUSE_MS, this.o.leaseMs / 4);
    for (let tries = 0; !over(); tries++) {
      try {
        return await access();
      } catch (err) {
        if (!isConflict(err) && !isOutage(err)) throw err;
        this.noteOutage(err);
        if (tries === 0) this.report(err);
      }
      await pause(tries, longest);
    }
    return undefined;
  }

  /** What a handler asks for waits for the store like the work of the worker itself (FIX-103), until it is aborted. */
  private forHandler<T>(
    signal: AbortSignal,
    access: (again: boolean) => Promise<T>,
  ): Promise<T> {
    return outlastOutage(access, {
      signal,
      noted: (err) => {
        this.noteOutage(err);
        this.report(err);
      },
    });
  }

  /**
   * A call a handler has started. The handler may look at it later, or never, and Node ends a process in which a
   * rejection has no handler at that moment: the failure is the handler's to see, and must not take the other executions
   * down (FIX-104). One that comes when the handler has returned is reported instead.
   */
  private contained<T>(
    executionId: string,
    call: Promise<T>,
    hasEffect = false,
  ): Promise<T> {
    const calls = this.running.get(executionId)?.calls;
    if (hasEffect) calls?.add(call);
    call
      .catch((err: unknown) => {
        if (!this.handlerRuns(executionId)) this.report(err);
      })
      .finally(() => calls?.delete(call));
    return call;
  }

  private handlerRuns(executionId: string): boolean {
    return this.running.get(executionId)?.phase === 'running';
  }

  /**
   * A handler that has returned, that has been given up on or that is being handed over can start nothing more: the next
   * attempt or activation of its task may be running by now, here or in another worker, and do the same (FIX-101).
   */
  private assertHandlerRuns(executionId: string): void {
    if (!this.handlerRuns(executionId) || this.abandoned.has(executionId))
      throw new AgentropyError(
        'StaleRevision',
        'The activation is over: its handler has returned or lost the lease',
        { details: { reason: 'fenced' } },
      );
  }

  /**
   * Takes note that the store failed this worker, for `recoverExpiredLeases`. `tick()` and `renewLeases()` do so
   * themselves; a loop calls it when it failed before it got to its tick.
   */
  noteOutage(err: unknown): void {
    if (isOutage(err)) this.grace.outage();
  }

  /** Counts and reports a failure the host contains (see `onError`). */
  report(err: unknown): void {
    const error = toAgentropyError(err);
    this.o.tasks.telemetry.count(METRICS.schedulerErrors, 1, {
      'agentropy.error.code': error.code,
    });
    try {
      this.o.onError?.(error);
    } catch {
      // A failing error hook must not break the pool either.
    }
  }

  private get store() {
    return this.o.tasks.o.store;
  }
  private now() {
    return this.o.tasks.o.now();
  }

  /** Recover expired leases, then lease due executions up to the free pool capacity. Returns how many started. */
  async tick(): Promise<number> {
    try {
      return await this.dispatch();
    } catch (err) {
      this.noteOutage(err);
      throw err;
    }
  }

  private async dispatch(): Promise<number> {
    await this.renew(false);
    const confirmed = await this.startUnconfirmed();
    await this.recoverExpiredLeases();
    await this.o.relay?.drain();
    const free = this.o.poolSize - this.running.size;
    if (free <= 0) return confirmed;
    const now = this.now();
    // Only what is due, from the `runAt` index (a backlog of retries waiting out their backoff costs nothing).
    const due = fairOrder(
      (
        await this.store.transaction((tx) =>
          tx.find<StoredExecution>('executions', {
            where: { state: 'queued' },
            range: { field: 'runAt', lte: now },
            limit: 1_000,
          }),
        )
      ).filter((e) => !this.running.has(e.id)),
    );
    // Cheap pre-check so tenants at their concurrency limit are not re-admitted every tick; lease() re-checks.
    const busy = new Map<string, number>();
    if (this.o.tasks.o.quotas)
      for (const r of await this.store.transaction((tx) =>
        tx.find<StoredExecution>('executions', { where: { state: 'running' } }),
      ))
        if (r.value.tenantId)
          busy.set(r.value.tenantId, (busy.get(r.value.tenantId) ?? 0) + 1);
    let started = 0;
    for (const e of due) {
      if (started >= free) break;
      const tenant = e.value.tenantId;
      const cap =
        tenant !== undefined
          ? this.o.tasks.o.quotas?.(tenant)?.maxConcurrentExecutions
          : undefined;
      if (cap !== undefined && (busy.get(tenant!) ?? 0) >= cap) continue;
      try {
        const taken = await this.take(e.id, async () => {
          const admission = await this.admit(e);
          return admission && this.lease(e.id, admission);
        });
        if (!taken) continue;
      } catch (err) {
        // A failed audit intent aborts the gate or lease transaction: nothing is dispatched; retried next tick.
        this.noteOutage(err);
        if (isAgentropyError(err, 'AuditCommitUnavailable')) continue;
        throw err;
      }
      if (tenant) busy.set(tenant, (busy.get(tenant) ?? 0) + 1);
      started++;
    }
    return confirmed + started;
  }

  /** Starts what `lease` returns, unless the execution runs already or an overlapping tick is at it. */
  private async take(
    executionId: string,
    lease: () => Promise<Leased | undefined>,
  ): Promise<boolean> {
    if (this.running.has(executionId) || this.taking.has(executionId))
      return false;
    this.taking.add(executionId);
    try {
      const leased = await lease();
      if (leased) this.start(leased);
      return leased !== undefined;
    } catch (err) {
      if (isOutage(err)) this.unconfirmed.add(executionId);
      throw err;
    } finally {
      this.taking.delete(executionId);
    }
  }

  /** Runs a leased execution in the pool. */
  private start({ exec, task }: Leased): void {
    this.unconfirmed.delete(exec.id);
    const controller = new AbortController();
    let release!: () => void;
    const done = new Promise<void>((r) => (release = r));
    this.running.set(exec.id, {
      done,
      release,
      controller,
      taskId: task.id,
      calls: new Set(),
    });
    void this.execute(exec, task, controller)
      .catch((err: unknown) => this.report(err))
      .finally(() => this.forget(exec.id));
  }

  /** Starts the executions whose lease was committed although the answer was lost. Returns how many. */
  private async startUnconfirmed(): Promise<number> {
    let started = 0;
    for (const id of this.unconfirmed) {
      let inDoubt = true;
      const lease = () =>
        this.store.transaction(async (tx) => {
          const e = await tx.get<StoredExecution>('executions', id);
          inDoubt = e?.value.state === 'queued'; // the commit may still be on its way
          return e && this.adopt(tx, e);
        });
      if (await this.take(id, lease)) started++;
      if (!inDoubt) this.unconfirmed.delete(id);
    }
    return started;
  }

  /**
   * Takes on an execution whose lease turns out to have been committed: no handler has seen it, so it runs as the
   * attempt it is instead of being recovered as lost when the lease runs out (FIX-093). If the task has been cancelled
   * since, it ends here.
   */
  private async adopt(
    tx: StoreTx,
    e: StoredDocument<StoredExecution>,
  ): Promise<Leased | undefined> {
    if (
      e.value.state !== 'running' ||
      e.value.workerId !== this.o.workerId ||
      !this.unconfirmed.has(e.id)
    )
      return undefined;
    const task = (await tx.get<TaskRecord>('tasks', e.value.taskId))!;
    if (task.value.cancelRequestedAt) {
      await this.lose(tx, e);
      return undefined;
    }
    const exec = await tx.update<StoredExecution>(
      'executions',
      e.id,
      e.revision,
      { ...e.value, leaseExpiresAt: addMs(this.now(), this.o.leaseMs) },
    );
    return { exec, task };
  }

  /**
   * Lease heartbeat (M2-01): extend the lease of every execution this pool is still running, so another worker
   * sharing the store does not recover it as lost while it makes progress. Fenced by state and epoch. Called by
   * the heartbeat timer of a started app (FIX-051); every tick does the same.
   */
  async renewLeases(): Promise<number> {
    return this.renew(true);
  }

  private async renew(heartbeat: boolean): Promise<number> {
    if (!this.running.size) return 0;
    const ids = [...this.running.keys()];
    const cancelled: string[] = [];
    const fenced: string[] = [];
    const extend = async (tx: StoreTx) => {
      cancelled.length = fenced.length = 0;
      let n = 0;
      for (const id of ids) {
        const e = await tx.get<StoredExecution>('executions', id);
        if (!e || e.value.state !== 'running') {
          // Another worker recovered this lease (we stalled past expiry): stop the handler, its result is fenced.
          fenced.push(id);
          continue;
        }
        await tx.update<StoredExecution>('executions', id, e.revision, {
          ...e.value,
          leaseExpiresAt: addMs(this.now(), this.o.leaseMs),
        });
        n++;
        // A cancel accepted by another worker reaches this one through the store (M3-02).
        const t = await tx.get<TaskRecord>('tasks', e.value.taskId);
        if (t?.value.cancelRequestedAt) cancelled.push(id);
      }
      return n;
    };
    const renewed = await this.downtime
      .of(() => this.store.transaction(extend), heartbeat)
      .catch((err: unknown) => {
        this.noteOutage(err); // a heartbeat runs beside the ticks
        throw err;
      });
    for (const id of fenced) {
      const r = this.running.get(id);
      if (!r || r.controller.signal.aborted) continue;
      r.controller.abort(
        new AgentropyError('StaleRevision', 'Execution lease was lost'),
      );
      this.guard(this.fence(id, r.controller));
    }
    for (const id of cancelled) {
      const r = this.running.get(id);
      if (r && !r.controller.signal.aborted)
        this.guard(this.cancelRunning(id, r.controller));
    }
    return renewed;
  }

  /** This worker's identity (M3-02). */
  get workerId(): string {
    return this.o.workerId;
  }

  /**
   * Revocation checkpoint (D-20): signal every execution this pool is running under `grantRef` to stop. The
   * handler sees its AbortSignal fire with `AuthorityExpired` (status revoked); its next protected effect is refused
   * anyway (grants are checked per operation), and the task waits behind the dispatch gate. Committed effects are
   * not rolled back: they stay in the effect journal for authorized compensation. Returns the affected task IDs.
   */
  async revokeAuthority(grantRef: string, tenantId: string): Promise<string[]> {
    const affected: string[] = [];
    for (const r of this.running.values()) {
      const t = await this.store.transaction((tx) =>
        tx.get<TaskRecord>('tasks', r.taskId),
      );
      if (t?.value.grantRef !== grantRef || t.value.tenantId !== tenantId)
        continue;
      r.controller.abort(
        new AgentropyError('AuthorityExpired', 'Delegated authority revoked', {
          details: { status: 'revoked' },
        }),
      );
      affected.push(t.id);
    }
    return affected;
  }

  /** Wait for every in-flight execution to settle. */
  async idle(): Promise<void> {
    while (this.running.size)
      await Promise.all([...this.running.values()].map((r) => r.done));
  }

  /**
   * Hands this worker's running executions over (FEAT-072): signal every handler to stop, expire the leases now so any
   * other worker recovers them at its next tick (E8, then the task's retry policy) instead of after `leaseMs`, and
   * drop them from the pool. What a handler returns after this is discarded. For a worker that is about to exit, once
   * its heartbeat has stopped; returns how many executions were handed over. While the store cannot answer, none is: the
   * failure is reported and the leases run out by themselves.
   */
  async handOver(): Promise<number> {
    const ids = [...this.running.keys()];
    if (!ids.length) return 0;
    for (const id of ids) {
      this.abandoned.add(id);
      this.running
        .get(id)
        ?.controller.abort(
          new AgentropyError(
            'ProviderUnavailable',
            'The worker is shutting down',
          ),
        );
    }
    // Another worker is to find on record what the handlers have done, so their calls get a moment to end now that they
    // are aborted and no more of them can start. If the store does not come back within two of the pauses in which it is
    // asked, the leases cannot be given up either. Nobody renews them meanwhile.
    await Promise.race([
      Promise.allSettled(
        ids.flatMap((id) => [...(this.running.get(id)?.calls ?? [])]),
      ),
      sleepUnref(Math.min(2 * LONGEST_PAUSE_MS, this.o.leaseMs / 2)),
    ]);
    let handedOver = ids.length;
    try {
      await this.store.transaction(async (tx) => {
        for (const id of ids) {
          const e = await tx.get<StoredExecution>('executions', id);
          if (
            e?.value.state === 'running' &&
            e.value.workerId === this.o.workerId
          )
            await tx.update<StoredExecution>('executions', e.id, e.revision, {
              ...e.value,
              leaseExpiresAt: this.now(),
            });
        }
      });
    } catch (err) {
      handedOver = 0;
      this.report(err);
    }
    for (const id of ids) this.forget(id);
    return handedOver;
  }

  /** Drop an execution from the pool (settled, or fenced after a cancel grace period). */
  private forget(executionId: string): void {
    const r = this.running.get(executionId);
    if (!r) return;
    this.running.delete(executionId);
    r.release();
  }

  /** Tick and settle until no due work remains (bounded). */
  async runUntilIdle(maxRounds = 100): Promise<void> {
    for (let i = 0; i < maxRounds; i++) {
      const started = await this.tick();
      await this.idle();
      if (started === 0) break;
    }
    await this.o.relay?.drain();
  }

  get activeCount(): number {
    return this.running.size;
  }

  /**
   * ADR-0024 activation eligibility gate, evaluated before every lease with a fresh grant check and policy
   * decision. A blocked task keeps its status (`assigned`) and its queued execution; the gate row records why,
   * and when (if ever) to look again. Deadlines are enforced while gated (T9). Returns undefined when not admitted.
   */
  private async admit(
    e: StoredDocument<StoredExecution>,
  ): Promise<Admission | undefined> {
    const now = this.now();
    const [task, gate] = await this.store.transaction(
      async (tx) =>
        [
          await tx.get<TaskRecord>('tasks', e.value.taskId),
          await tx.get<DispatchGate>('gates', e.value.taskId),
        ] as const,
    );
    if (!task || task.value.status !== 'assigned') return undefined;
    if (task.value.deadline && task.value.deadline <= now) {
      await this.store.transaction(async (tx) => {
        const cur = await tx.get<TaskRecord>('tasks', task.id);
        if (cur && cur.revision === task.revision)
          await this.o.tasks.terminate(tx, cur, 'failed', 'T9', {
            code: 'Timeout',
            message: 'Task deadline passed',
          });
      });
      return undefined;
    }
    // No busy retries: a gate waits for its scheduled check, or for reauthorization when it has none.
    if (
      gate &&
      (gate.value.nextCheckAt === null || gate.value.nextCheckAt > now)
    )
      return undefined;
    const grantRef = gate?.value.grantRef ?? task.value.grantRef;
    const verdict = await this.dispatchDecision(task.value, grantRef);
    if (verdict === 'allow')
      return {
        taskRevision: task.revision,
        gateRevision: gate?.revision ?? null,
        ...(grantRef ? { grantRef } : {}),
      };
    await this.store.transaction(async (tx) => {
      const t = await tx.get<TaskRecord>('tasks', task.id);
      const g = await tx.get<DispatchGate>('gates', task.id);
      // CAS on both the task and the gate: a concurrent scheduler or a cancel wins, this decision is dropped.
      if (!t || t.revision !== task.revision) return;
      if ((g?.revision ?? null) !== (gate?.revision ?? null)) return;
      await this.writeGate(tx, t, g, verdict, grantRef);
    });
    return undefined;
  }

  private async writeGate(
    tx: StoreTx,
    t: StoredDocument<TaskRecord>,
    g: StoredDocument<DispatchGate> | undefined,
    reason: GateReason,
    grantRef: string | undefined,
  ): Promise<void> {
    const now = this.now();
    const attempt = (g?.value.attempt ?? 0) + 1;
    const r = this.o.gateRetry;
    const retry = reason === 'policy-indeterminate' && attempt < r.maxAttempts;
    const value: DispatchGate = {
      taskId: t.id,
      taskRevision: t.revision,
      reason,
      nextCheckAt: retry
        ? addMs(now, Math.min(r.maxMs, r.initialMs * 2 ** (attempt - 1)))
        : null,
      ...(grantRef ? { grantRef } : {}),
      lastDecisionAt: now,
      attempt,
    };
    this.o.tasks.telemetry.count(METRICS.dispatchGated, 1, {
      'agentropy.gate.reason': reason,
    });
    if (g) await tx.update<DispatchGate>('gates', g.id, g.revision, value);
    else await tx.insert<DispatchGate>('gates', t.id, value);
    await this.o.tasks.audit(
      tx,
      { id: t.value.callerId, tenantId: t.value.tenantId },
      {
        type: 'task.dispatch',
        action: 'task:dispatch',
        resource: { type: 'task', id: t.id },
        decision: reason === 'policy-indeterminate' ? 'error' : 'deny',
        details: { reason, attempt, retry },
        correlationId: t.value.correlationId,
        taskId: t.id,
      },
    );
  }

  /** Fresh grant check and policy decision for dispatching a task; never reuses an earlier Allow. */
  private async dispatchDecision(
    t: TaskRecord,
    grantRef: string | undefined,
  ): Promise<'allow' | GateReason> {
    const grants = this.o.tasks.o.grants;
    if (grantRef && grants) {
      let status: string;
      try {
        status = await grants.check(grantRef, t.tenantId);
      } catch {
        return 'policy-indeterminate';
      }
      if (status === 'expired') return 'authority-expired';
      if (status !== 'valid') return 'authority-revoked';
    }
    const principal: TrustedPrincipal = {
      id: t.callerId,
      type: t.callerType ?? 'user',
      tenantId: t.tenantId,
      ...(grantRef ? { delegatedAuthorityRef: grantRef } : {}),
    };
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const decision = await Promise.race([
        this.o.tasks.o.pdp.decide(
          {
            principal,
            action: 'task:dispatch',
            resource: {
              type: 'agent-instance',
              id: t.instanceId,
              tenantId: t.tenantId,
            },
          },
          abort.signal,
        ),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            abort.abort();
            reject(new Error('policy decision timed out'));
          }, this.o.pdpTimeoutMs);
        }),
      ]);
      const effect = (decision as { effect?: unknown } | null)?.effect;
      if (effect === 'allow') return 'allow';
      if (effect === 'deny') return 'policy-denied';
      return 'policy-indeterminate';
    } catch {
      return 'policy-indeterminate';
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Store-wide per-tenant concurrency (M3-02, `maxConcurrentExecutions`): counted inside the lease transaction over
   * every worker's running executions, so workers sharing the store cannot overshoot together.
   */
  private async tenantAtCapacity(
    tx: StoreTx,
    tenantId: string | undefined,
  ): Promise<boolean> {
    if (!tenantId) return false;
    const limit = this.o.tasks.o.quotas?.(tenantId)?.maxConcurrentExecutions;
    if (limit === undefined) return false;
    const running = (
      await tx.find<StoredExecution>('executions', {
        where: { state: 'running', tenantId },
      })
    ).length;
    return running >= limit;
  }

  /** E2+E3 with T3 in one transaction; the lease epoch fences every later write of this execution. */
  private async lease(
    executionId: string,
    admission: Admission,
  ): Promise<Leased | undefined> {
    return this.store.transaction(async (tx) => {
      const e = await tx.get<StoredExecution>('executions', executionId);
      // An earlier lease whose answer was lost may be committed only now, while this one waits for the row.
      if (e?.value.state === 'running') return this.adopt(tx, e);
      if (!e || e.value.state !== 'queued') return undefined;
      const t = (await tx.get<TaskRecord>('tasks', e.value.taskId))!;
      if (t.value.status !== 'assigned') return undefined;
      if (await this.tenantAtCapacity(tx, t.value.tenantId)) return undefined;
      // Lease fence (ADR-0024): the admission decision is only valid for the task and gate revisions it saw.
      const gate = await tx.get<DispatchGate>('gates', t.id);
      if (
        t.revision !== admission.taskRevision ||
        (gate?.revision ?? null) !== admission.gateRevision
      )
        return undefined;
      if (gate) {
        await tx.remove('gates', gate.id, gate.revision);
        await this.o.tasks.audit(
          tx,
          { id: t.value.callerId, tenantId: t.value.tenantId },
          {
            type: 'task.dispatch',
            action: 'task:dispatch',
            resource: { type: 'task', id: t.id },
            decision: 'allow',
            details: { after: gate.value.reason, attempts: gate.value.attempt },
            correlationId: t.value.correlationId,
            taskId: t.id,
          },
        );
      }
      const epoch = (t.value.leaseEpoch ?? 0) + 1;
      assertTransition(EXECUTION_MACHINE, 'queued', 'leased', 'E2');
      assertTransition(EXECUTION_MACHINE, 'leased', 'running', 'E3');
      const now = this.now();
      const exec = await tx.update<StoredExecution>(
        'executions',
        e.id,
        e.revision,
        {
          ...e.value,
          state: 'running',
          leaseEpoch: epoch,
          leaseExpiresAt: addMs(now, this.o.leaseMs),
          startedAt: now,
          tenantId: t.value.tenantId,
          workerId: this.o.workerId,
        },
      );
      const task = await this.o.tasks.transition(tx, t, 'running', 'T3', {
        leaseEpoch: epoch,
        ...(admission.grantRef ? { grantRef: admission.grantRef } : {}),
      });
      return { exec, task };
    });
  }

  private async execute(
    exec: StoredDocument<StoredExecution>,
    task: StoredDocument<TaskRecord>,
    controller: AbortController,
  ): Promise<void> {
    const t = task.value;
    const telemetry = this.o.tasks.telemetry;
    const started = performance.now();
    let disposition:
      AgentDisposition<unknown> | { kind: 'threw'; error: AgentropyError };
    let span: TelemetrySpan | undefined;
    let codecVersion = 1;
    try {
      const provider = this.o.implementations.get(
        t.snapshot.implementation.providerId,
        t.snapshot.implementation.providerVersion,
      );
      const agent = provider.createAgent(t.snapshot.implementation);
      const loaded = await this.outlast(
        () => this.resumeState(t.taskId, exec.value.activation),
        () => controller.signal.aborted,
      );
      controller.signal.throwIfAborted(); // cancelled, revoked or fenced before the handler was called
      const resumed = loaded!;
      const { wakeReason, causeTraceparent } = resumed;
      codecVersion = agent.checkpointCodec?.version ?? 1;
      const checkpoint = decodeCheckpoint(
        agent.checkpointCodec,
        resumed.checkpoint,
        resumed.checkpointVersion,
      );
      span = telemetry.startSpan(SPANS.execute, {
        kind: 'consumer',
        ...(t.traceparent ? { parent: t.traceparent } : {}),
        ...(causeTraceparent ? { links: [causeTraceparent] } : {}),
        attributes: {
          'agentropy.tenant.id': t.tenantId,
          'agentropy.task.id': t.taskId,
          'agentropy.execution.id': exec.id,
          'agentropy.agent.id': t.snapshot.definition.id,
          'agentropy.activation': exec.value.activation,
          'agentropy.attempt': exec.value.attempt,
          'agentropy.trigger': exec.value.trigger,
          ...(wakeReason ? { 'agentropy.wake.kind': wakeReason.kind } : {}),
        },
      });
      const invocation: AgentInvocation = {
        taskId: t.taskId,
        executionId: exec.id,
        activation: exec.value.activation,
        attempt: exec.value.attempt,
        input: t.input,
        trigger: exec.value.trigger,
        ...(checkpoint !== undefined ? { checkpoint } : {}),
        ...(wakeReason ? { wakeReason } : {}),
      };
      const context = this.context(t, exec, controller, span.traceparent);
      disposition = await this.handle(exec.id, controller, () =>
        agent.handle(invocation, context),
      );
      // Validate a wake-up request before it reaches the transition transaction (invalid → non-retryable failure).
      if (disposition.kind === 'waiting') {
        if (!disposition.wakeup?.anyOf?.length) {
          throw new AgentropyError(
            'SchemaViolation',
            'A waiting disposition needs at least one wake-up condition',
            { details: { reason: 'wakeup' } },
          );
        }
        // Timers and the timeout are compared as strings: only UTC ISO-8601 instants get through (FEAT-038.3).
        disposition = {
          ...disposition,
          wakeup: {
            ...disposition.wakeup,
            anyOf: disposition.wakeup.anyOf.map((c) =>
              c.kind === 'timer'
                ? { ...c, at: normalizeInstant(c.at, 'timer.at') }
                : c,
            ),
            ...(disposition.wakeup.timeoutAt !== undefined
              ? {
                  timeoutAt: normalizeInstant(
                    disposition.wakeup.timeoutAt,
                    'timeoutAt',
                  ),
                }
              : {}),
          },
        };
        for (const c of disposition.wakeup.anyOf)
          if (c.kind === 'schedule')
            nextOccurrence(c.cron, c.timezone, this.now());
        // Long-lived tasks cycle through activations; their checkpoint must stay bounded (R-37, AC-20).
        const size = Buffer.byteLength(
          JSON.stringify(disposition.checkpoint ?? null),
        );
        if (size > this.o.maxCheckpointBytes)
          throw new AgentropyError(
            'SchemaViolation',
            `Checkpoint of ${size} bytes exceeds the ${this.o.maxCheckpointBytes}-byte limit`,
            {
              details: {
                reason: 'checkpointTooLarge',
                size,
                limit: this.o.maxCheckpointBytes,
              },
            },
          );
        // A human action's dueAt is its only timeout (human-actions.md "Expiry (single mechanism)").
        if (
          disposition.wakeup.timeoutAt &&
          disposition.wakeup.anyOf.some((c) => c.kind === 'human-action')
        )
          throw new AgentropyError(
            'SchemaViolation',
            'A human-action wait must not set timeoutAt; the request dueAt is its timeout',
            { details: { reason: 'humanActionTimeout' } },
          );
      }
    } catch (err) {
      disposition = {
        kind: 'threw',
        error: toAgentropyError(err, t.correlationId),
      };
    }
    const outcome =
      disposition.kind === 'threw'
        ? disposition.error.code
        : disposition.kind === 'failed'
          ? disposition.code
          : undefined;
    span?.setAttributes({ 'agentropy.disposition': disposition.kind });
    if (outcome) span?.fail(outcome);
    span?.end();
    telemetry.record(METRICS.executionDuration, performance.now() - started, {
      'agentropy.agent.id': t.snapshot.definition.id,
      'agentropy.disposition': disposition.kind,
    });
    await this.settle(exec, disposition, codecVersion);
  }

  /**
   * Calls the handler, for at most `maxActivationMs`: then it is aborted, and fenced if it ignores the signal. The time
   * in which the heartbeat gets no answer from the store does not count, because the calls of the handler wait for it
   * (FIX-103). A call that fails while the heartbeat gets through is not waited for without end.
   *
   * Unless the task is completed, the calls the handler has left behind belong to the activation: the next attempt or
   * activation starts when they are over and on record, or else it would repeat them (FIX-101). That is how it is when one
   * of several calls made at a time fails, and the handler with it.
   */
  private async handle(
    executionId: string,
    controller: AbortController,
    call: () => Promise<AgentDisposition<unknown>>,
  ): Promise<AgentDisposition<unknown>> {
    const entry = this.running.get(executionId);
    let limit: NodeJS.Timeout;
    this.downtime.answered(); // the store has just given us the task: an outage that nobody waited for is over
    let counted = this.downtime.ms;
    const allow = (ms: number) => {
      limit = setTimeout(() => {
        const away = this.downtime.ms - counted;
        counted += away;
        if (away > 0) allow(away);
        else this.guard(this.timeoutRunning(executionId, controller));
      }, ms);
      limit.unref();
    };
    allow(this.o.maxActivationMs);
    if (entry) entry.phase = 'running';
    let completed = false;
    try {
      const disposition = await call();
      completed = disposition.kind === 'completed';
      return disposition;
    } finally {
      if (entry) {
        entry.phase = 'ending';
        if (!completed) await Promise.allSettled(entry.calls);
        delete entry.phase;
      }
      clearTimeout(limit!);
    }
  }

  /**
   * Writes the disposition. While the store cannot answer, it is kept and written once the store can (FIX-093); its place
   * in the pool stays taken, and a renewal of the lease comes with the first tick or heartbeat that gets through. Any
   * other store failure is retried a few times, then reported, and the execution is left to lease expiry, which
   * recovers it (E8, then retry or failure); the pool and its other executions carry on (FEAT-037.2). A fenced
   * (stale-epoch) write is expected after lease loss, cancel grace expiry or a timeout fence, and when the answer to
   * an earlier try was lost: there is nothing left to write.
   */
  private async settle(
    exec: StoredDocument<StoredExecution>,
    d: AgentDisposition<unknown> | { kind: 'threw'; error: AgentropyError },
    codecVersion: number,
  ): Promise<void> {
    const attempts = 3;
    for (let attempt = 1; ; attempt++) {
      try {
        await this.outlast(
          () => this.applyDisposition(exec, d, codecVersion),
          // Handed over at shutdown: the execution now belongs to whichever worker recovers its lease.
          () => this.abandoned.has(exec.id),
        );
        break;
      } catch (err) {
        if (isAgentropyError(err, 'StaleRevision') && hasReason(err, 'fenced'))
          break;
        if (attempt >= attempts) {
          this.report(err);
          break;
        }
        await new Promise((r) => setTimeout(r, 50 * attempt));
      }
    }
    this.abandoned.delete(exec.id);
  }

  /**
   * The checkpoint, and what woke the task: every attempt of an activation gets both (FIX-095). The registration that
   * fired is kept until the task waits again.
   */
  private async resumeState(
    taskId: string,
    activation: number,
  ): Promise<{
    checkpoint?: unknown;
    checkpointVersion?: number;
    wakeReason?: WakeReason;
    causeTraceparent?: string;
  }> {
    return this.store.transaction(async (tx) => {
      const cp = await tx.get<{ data: unknown; version?: number }>(
        'checkpoints',
        taskId,
      );
      const stored = cp
        ? {
            checkpoint: cp.value.data,
            checkpointVersion: cp.value.version ?? 1,
          }
        : {};
      if (activation === 1) return stored; // nothing has woken it yet
      const fired = (
        await tx.find<WakeupRecord>('wakeups', {
          where: { taskId, status: 'fired' },
        })
      ).at(-1);
      return {
        ...stored,
        ...(fired?.value.reason ? { wakeReason: fired.value.reason } : {}),
        ...(fired?.value.causeTraceparent
          ? { causeTraceparent: fired.value.causeTraceparent }
          : {}),
      };
    });
  }

  /** Applies a disposition only if this execution still holds the lease (same epoch, still running). */
  private async applyDisposition(
    exec: StoredDocument<StoredExecution>,
    d: AgentDisposition<unknown> | { kind: 'threw'; error: AgentropyError },
    codecVersion = 1,
  ): Promise<void> {
    await this.store.transaction(async (tx) => {
      const e = await tx.get<StoredExecution>('executions', exec.id);
      const cur = (await tx.get<TaskRecord>('tasks', exec.value.taskId))!;
      if (
        !e ||
        e.value.state !== 'running' ||
        e.value.leaseEpoch !== exec.value.leaseEpoch ||
        cur.value.leaseEpoch !== exec.value.leaseEpoch
      ) {
        throw new AgentropyError(
          'StaleRevision',
          'Execution no longer holds the lease',
          { details: { reason: 'fenced' } },
        );
      }
      const end = (state: StoredExecution['state'], edge: string) => {
        assertTransition(EXECUTION_MACHINE, 'running', state, edge);
        return tx.update<StoredExecution>('executions', e.id, e.revision, {
          ...e.value,
          state,
          endedAt: this.now(),
        });
      };
      const t = cur.value;
      if (t.cancelRequestedAt) {
        await end('aborted', 'E7b');
        await this.o.tasks.terminate(tx, cur, 'cancelled', 'T11', {
          code: 'Cancelled',
          message: 'cancelled',
        });
        return this.prune(tx, t.taskId);
      }
      if (d.kind === 'completed') {
        const def = this.o.tasks.o.definitions.require(t.definition);
        // An output JSON cannot represent (a BigInt, a cycle) is the handler's mistake like any other bad output: fail
        // once (T8). Left to throw here, the transaction would fail on every try and the handler would run again.
        let outputBytes: number;
        try {
          outputBytes = Buffer.byteLength(JSON.stringify(d.output ?? null));
        } catch {
          await end('failed', 'E6');
          await this.o.tasks.terminate(tx, cur, 'failed', 'T8', {
            code: 'SchemaViolation',
            message: 'Output cannot be serialized as JSON',
          });
          return this.prune(tx, t.taskId);
        }
        try {
          if (def.outputSchema !== undefined)
            validateAgainst(def.outputSchema, d.output, `${def.id} output`);
        } catch {
          await end('failed', 'E6');
          await this.o.tasks.terminate(tx, cur, 'failed', 'T8', {
            code: 'SchemaViolation',
            message: 'Output does not match outputSchema',
          });
          return this.prune(tx, t.taskId);
        }
        if (outputBytes > this.o.maxOutputBytes) {
          await end('failed', 'E6');
          await this.o.tasks.terminate(tx, cur, 'failed', 'T8', {
            code: 'SchemaViolation',
            message: `Output exceeds the ${this.o.maxOutputBytes}-byte limit`,
          });
          return this.prune(tx, t.taskId);
        }
        await end('succeeded', 'E4');
        await this.o.tasks.terminate(
          tx,
          cur,
          'completed',
          'T7',
          undefined,
          d.output,
        );
        return this.prune(tx, t.taskId);
      }
      if (d.kind === 'waiting') {
        await end('yielded', 'E5');
        // T4: checkpoint and wake-up registration commit together, before the lease is released.
        const cp = await tx.get('checkpoints', t.taskId);
        if (cp)
          await tx.update('checkpoints', t.taskId, cp.revision, {
            taskId: t.taskId,
            data: d.checkpoint,
            version: codecVersion,
          });
        else
          await tx.insert('checkpoints', t.taskId, {
            taskId: t.taskId,
            data: d.checkpoint,
            version: codecVersion,
          });
        for (const old of await tx.find<WakeupRecord>('wakeups', {
          where: { taskId: t.taskId, status: 'fired' },
        })) {
          await tx.update('wakeups', old.id, old.revision, {
            ...old.value,
            status: 'revoked',
          });
        }
        // Per-condition due times: timers fire at `at`, schedules at their next occurrence (re-registered each activation).
        const conditionDue = d.wakeup.anyOf.map((c) =>
          c.kind === 'timer'
            ? c.at
            : c.kind === 'schedule'
              ? nextOccurrence(c.cron, c.timezone, this.now())
              : null,
        );
        // The task's own deadline is a due time too: a waiting task past it fails with T9 (FEAT-038.1).
        const times = [
          ...conditionDue.filter((x): x is string => x !== null),
          ...(d.wakeup.timeoutAt ? [d.wakeup.timeoutAt] : []),
          ...(t.deadline ? [t.deadline] : []),
        ].sort();
        const id = this.o.tasks.newId('wakeup');
        await tx.insert<WakeupRecord>('wakeups', id, {
          id,
          taskId: t.taskId,
          conditions: d.wakeup.anyOf,
          conditionDue,
          ...(d.wakeup.timeoutAt ? { timeoutAt: d.wakeup.timeoutAt } : {}),
          onTimeout: d.wakeup.onTimeout ?? 'resume',
          status: 'armed',
          dueAt: times[0] ?? null,
          // Non-time conditions may already hold (an event in the mailbox, a finished child): check once now.
          checkAt: conditionDue.includes(null)
            ? this.now()
            : (times[0] ?? null),
        });
        await this.o.tasks.transition(tx, cur, 'waiting', 'T4', {
          waitingOn: d.wakeup,
        });
        return this.prune(tx, t.taskId);
      }
      // Lost authority or an unavailable policy decision at a protected effect is not a handler failure:
      // the task goes back to `assigned` behind the dispatch gate (T6), keeping its checkpoint and journal.
      if (
        d.kind === 'threw' &&
        (d.error.code === 'AuthorityExpired' ||
          d.error.code === 'PolicyDecisionUnavailable')
      ) {
        await end('failed', 'E6');
        const next = await this.o.tasks.transition(tx, cur, 'assigned', 'T6');
        await this.o.tasks.queueExecution(
          tx,
          t.taskId,
          t.activation,
          t.attempt,
          'retry',
          this.now(),
        );
        const status = d.error.details?.['status'];
        await this.writeGate(
          tx,
          next,
          await tx.get<DispatchGate>('gates', t.taskId),
          d.error.code === 'PolicyDecisionUnavailable'
            ? 'policy-indeterminate'
            : status === 'revoked'
              ? 'authority-revoked'
              : 'authority-expired',
          t.grantRef,
        );
        return this.prune(tx, t.taskId);
      }
      const failure =
        d.kind === 'threw'
          ? {
              code: d.error.code,
              message: d.error.message,
              retryable: d.error.code === 'Internal' ? true : d.error.retryable,
            }
          : { code: d.code, message: d.message, retryable: d.retryable };
      await end('failed', 'E6');
      const policy = t.retryPolicy ?? DEFAULT_RETRY;
      if (failure.retryable && t.attempt < policy.maxAttempts) {
        const delay = Math.min(
          policy.backoff.maxMs,
          policy.backoff.initialMs *
            policy.backoff.multiplier ** (t.attempt - 1),
        );
        const next = await this.o.tasks.transition(tx, cur, 'assigned', 'T6', {
          attempt: t.attempt + 1,
        });
        await this.o.tasks.queueExecution(
          tx,
          t.taskId,
          t.activation,
          next.value.attempt,
          'retry',
          addMs(this.now(), delay),
        );
      } else {
        await this.o.tasks.terminate(tx, cur, 'failed', 'T8', {
          code: failure.code,
          message: failure.message,
        });
      }
      return this.prune(tx, t.taskId);
    });
  }

  /**
   * E8 for executions whose lease expired (crashed worker); the task retries (T6) or fails (T8). After an outage this
   * worker has seen, the leases of other workers are left alone for one more `leaseMs` ({@link LeaseGrace}). A lease under
   * its own `workerId` that it is not running is its own from before a restart: nobody will renew that one.
   */
  async recoverExpiredLeases(): Promise<number> {
    const now = this.now();
    let look!: ReturnType<LeaseGrace['look']>;
    const recovered = await this.store.transaction(async (tx) => {
      let recovered = 0;
      look = this.grace.look(Date.parse(now));
      for (const state of ['leased', 'running'] as const) {
        for (const e of await tx.find<StoredExecution>('executions', {
          where: { state },
        })) {
          const until = e.value.leaseExpiresAt;
          if (!until) continue;
          // Asked first: a look has to take in every lease of another worker, also one that is passed over anyway.
          const spared =
            e.value.workerId !== this.o.workerId && look.spares(e.id, until);
          if (
            spared ||
            until > now ||
            this.running.has(e.id) ||
            this.taking.has(e.id) ||
            this.unconfirmed.has(e.id)
          )
            continue;
          if (await this.lose(tx, e)) recovered++;
        }
      }
      return recovered;
    });
    look.done();
    return recovered;
  }

  /**
   * E8, by the task's retry policy: the task retries (T6), fails (T8) or, if that has been asked for, is cancelled (T11).
   * Returns whether the task was still running.
   */
  private async lose(
    tx: StoreTx,
    e: StoredDocument<StoredExecution>,
  ): Promise<boolean> {
    const now = this.now();
    assertTransition(EXECUTION_MACHINE, e.value.state, 'lost', 'E8');
    await tx.update<StoredExecution>('executions', e.id, e.revision, {
      ...e.value,
      state: 'lost',
      endedAt: now,
    });
    const cur = (await tx.get<TaskRecord>('tasks', e.value.taskId))!;
    if (cur.value.status !== 'running') return false;
    if (cur.value.cancelRequestedAt) {
      await this.o.tasks.terminate(tx, cur, 'cancelled', 'T11', {
        code: 'Cancelled',
        message: 'cancelled',
      });
    } else if (
      cur.value.attempt < (cur.value.retryPolicy ?? DEFAULT_RETRY).maxAttempts
    ) {
      const next = await this.o.tasks.transition(tx, cur, 'assigned', 'T6', {
        attempt: cur.value.attempt + 1,
      });
      await this.o.tasks.queueExecution(
        tx,
        cur.id,
        cur.value.activation,
        next.value.attempt,
        'retry',
        now,
      );
    } else {
      await this.o.tasks.terminate(tx, cur, 'failed', 'T8', {
        code: 'Internal',
        message: 'Lease lost and attempts exhausted',
      });
    }
    return true;
  }

  /**
   * maxActivationMs elapsed (FEAT-037.2): abort the handler with `Timeout`; if it has not returned after the grace
   * period, fence it as a lost lease (E8, then the task's retry policy). Its late result is discarded. So is that of a
   * handler that has been told to stop before, when its authority was revoked, and did not (FIX-099).
   */
  private async timeoutRunning(
    executionId: string,
    controller: AbortController,
  ): Promise<void> {
    controller.abort(
      new AgentropyError('Timeout', 'Activation exceeded maxActivationMs'),
    );
    await this.fence(executionId, controller, async (tx) => {
      const e = await tx.get<StoredExecution>('executions', executionId);
      if (e?.value.state === 'running') await this.lose(tx, e);
    });
  }

  /** Cooperative cancel: fire AbortSignal; if the handler has not returned after the grace period, fence it (E8 + T11). */
  private async cancelRunning(
    executionId: string,
    controller: AbortController,
  ): Promise<void> {
    controller.abort(
      new AgentropyError('TaskCancelled', 'Task cancellation requested'),
    );
    await this.fence(executionId, controller, async (tx) => {
      const e = await tx.get<StoredExecution>('executions', executionId);
      if (!e || e.value.state !== 'running') return;
      assertTransition(EXECUTION_MACHINE, 'running', 'lost', 'E8');
      await tx.update<StoredExecution>('executions', e.id, e.revision, {
        ...e.value,
        state: 'lost',
        endedAt: this.now(),
      });
      const cur = (await tx.get<TaskRecord>('tasks', e.value.taskId))!;
      if (cur.value.status === 'running')
        await this.o.tasks.terminate(tx, cur, 'cancelled', 'T11', {
          code: 'Cancelled',
          message: 'cancel grace period expired',
        });
    });
  }

  /**
   * Gives an aborted handler its grace period and then, if it still has not returned, takes the execution away from it
   * with `write`, unless its lease is lost already, and frees its place in the pool; a late result is fenced by
   * `applyDisposition`. A handler that has returned is not fenced, also not while its result waits for the store.
   */
  private async fence(
    executionId: string,
    { signal }: AbortController,
    write?: (tx: StoreTx) => Promise<void>,
  ): Promise<void> {
    const hangs = () => this.running.get(executionId)?.phase !== undefined;
    await sleepUnref(this.o.cancelGraceMs);
    if (write) {
      if (hangs()) await recorded(signal); // what it has done comes first (FIX-101)
      await this.outlast(
        () => this.store.transaction(write),
        () => !hangs(),
      );
    }
    if (hangs()) this.forget(executionId);
  }

  /** Keep only the last N terminal executions of a task (R-37). */
  private async prune(tx: StoreTx, taskId: string): Promise<void> {
    const terminal = (
      await tx.find<StoredExecution>('executions', { where: { taskId } })
    ).filter((e) => !['queued', 'leased', 'running'].includes(e.value.state));
    for (const e of terminal.slice(
      0,
      Math.max(0, terminal.length - this.o.keepExecutions),
    ))
      await tx.remove('executions', e.id, e.revision);
  }

  private context(
    t: TaskRecord,
    exec: StoredDocument<StoredExecution>,
    controller: AbortController,
    traceparent?: string,
  ): AgentContext {
    const principal: TrustedPrincipal = {
      id: t.instanceId,
      type: 'agent',
      tenantId: t.tenantId,
      ...(t.grantRef ? { delegatedAuthorityRef: t.grantRef } : {}),
    };
    return {
      tenantId: t.tenantId,
      agentInstanceId: t.instanceId,
      taskId: t.taskId,
      executionId: exec.id,
      principal,
      correlationId: t.correlationId,
      ...(t.deadline ? { deadline: t.deadline } : {}),
      signal: controller.signal,
      capabilities: this.capabilityAccess(
        t,
        exec.id,
        principal,
        controller.signal,
        traceparent,
      ),
      progress: {
        report: (p) => {
          const eventId = this.o.tasks.newId('event');
          const emit = (again: boolean) =>
            this.store.transaction(async (tx) => {
              if (again && (await tx.get('outbox', eventId))) return;
              const cur = (await tx.get<TaskRecord>('tasks', t.taskId))!;
              await this.o.tasks.emit(
                tx,
                cur.value,
                cur.revision,
                'agentProgressUpdated',
                p,
                eventId,
              );
            });
          const report = async () => {
            this.assertHandlerRuns(exec.id);
            await this.forHandler(controller.signal, emit);
          };
          return this.contained(exec.id, report());
        },
      },
      skills: this.containedAccess(
        exec.id,
        this.o.skills?.(t, controller.signal) ?? EMPTY_SKILLS,
      ),
    };
  }

  /** What the host gives handlers to call directly, all of it, with its failures contained like those of the rest. */
  private containedAccess<T extends object>(executionId: string, access: T): T {
    // Not a proxy of the object itself: that would have to show the methods of a frozen one as they are.
    const shell = Object.create(Object.getPrototypeOf(access) as object) as T;
    const get = (name: PropertyKey): unknown => {
      const member: unknown = Reflect.get(access, name);
      if (typeof member !== 'function') return member;
      return (...args: unknown[]): unknown => {
        const result: unknown = Reflect.apply(member, access, args);
        return result instanceof Promise
          ? this.contained(executionId, result)
          : result;
      };
    };
    return new Proxy(shell, {
      has: (_, name) => Reflect.has(access, name),
      get: (_, name) => get(name),
      // The next two are for a handler that spreads it.
      ownKeys: () => Reflect.ownKeys(access),
      getOwnPropertyDescriptor: (_, name) => {
        const own = Reflect.getOwnPropertyDescriptor(access, name);
        return (
          own && {
            value: get(name),
            ...(own.enumerable ? { enumerable: true } : {}),
            configurable: true,
          }
        );
      },
    });
  }

  /** The only handler effect surface: pinned bindings, declared operations, step keys, fresh authorization. */
  private capabilityAccess(
    t: TaskRecord,
    executionId: string,
    principal: TrustedPrincipal,
    signal: AbortSignal,
    traceparent?: string,
  ): CapabilityAccess {
    const telemetry = this.o.tasks.telemetry;
    const traced = async <O>(
      capabilityId: string,
      operation: string,
      run: (span: TelemetrySpan) => Promise<O>,
    ): Promise<O> => {
      const span = telemetry.startSpan(SPANS.capability, {
        kind: 'client',
        ...(traceparent ? { parent: traceparent } : {}),
        attributes: {
          'agentropy.task.id': t.taskId,
          'agentropy.capability.id': capabilityId,
          'agentropy.capability.operation': operation,
        },
      });
      let result = 'ok';
      try {
        return await run(span);
      } catch (err) {
        result = (err as { code?: string }).code ?? 'Internal';
        span.fail(result);
        throw err;
      } finally {
        span.end();
        telemetry.count(METRICS.capabilityCalls, 1, {
          'agentropy.capability.id': capabilityId,
          'agentropy.capability.operation': operation,
          'agentropy.result': result,
        });
      }
    };
    return {
      invoke: <I, O>(
        capabilityId: string,
        operation: string,
        input: I,
        options: { stepKey?: string } = {},
      ): Promise<O> => {
        let hasEffect = false; // known when `traced` returns: nothing is awaited before it is set
        const result = traced(capabilityId, operation, async (span) => {
          this.assertHandlerRuns(executionId);
          const callId = randomUUID();
          const binding = t.snapshot.bindings.find(
            (b) => b.id === capabilityId,
          );
          if (!binding)
            throw new AgentropyError(
              'CapabilityNotDeclared',
              `Capability ${capabilityId} is not in this task's snapshot`,
              { details: { id: capabilityId } },
            );
          const contract = this.o.tasks.o.acceptance.contracts.find(
            (c) => c.id === binding.id && c.version === binding.version,
          );
          const op = contract?.operations.find((x) => x.name === operation);
          if (!op)
            throw new AgentropyError(
              'UnsupportedOperation',
              `${capabilityId}.${operation} is not declared`,
              { details: { id: capabilityId, operation } },
            );
          hasEffect = op.effect !== 'read';
          if (op.effect === 'external' && !options.stepKey)
            throw new AgentropyError(
              'SchemaViolation',
              `${capabilityId}.${operation} requires a stepKey`,
              { details: { reason: 'missingStepKey' } },
            );
          const provider = this.o.capabilityProviders.get(binding.providerId);
          const call = async () => {
            // SEC-02: every protected (non-read) effect re-validates the delegated grant; no stale Allow.
            if (op.effect !== 'read' && t.grantRef && this.o.tasks.o.grants) {
              const status = await this.o.tasks.o.grants
                .check(t.grantRef, t.tenantId)
                .catch(() => {
                  throw new AgentropyError(
                    'PolicyDecisionUnavailable',
                    'Grant status unavailable',
                  );
                });
              if (status !== 'valid')
                throw new AgentropyError(
                  'AuthorityExpired',
                  `Delegated authority ${status}`,
                  { details: { status } },
                );
            }
            await enforcePolicy(
              this.o.tasks.o.pdp,
              {
                principal,
                action: op.permission,
                resource: {
                  type: 'capability',
                  id: capabilityId,
                  tenantId: t.tenantId,
                },
              },
              signal,
            );
            // The operation's declared input, before the provider sees it (FEAT-071): a malformed input fails the call
            // with a SchemaViolation, which is not retried.
            validateAgainst(
              op.inputSchema,
              input,
              `${capabilityId}.${operation} input`,
            );
            if (!provider)
              throw new AgentropyError(
                'ProviderUnavailable',
                `Capability provider ${binding.providerId} is not available`,
                { details: { id: capabilityId } },
              );
            return provider.invoke<I, O>(operation, input, {
              tenantId: t.tenantId,
              taskId: t.taskId,
              executionId,
              activation: t.activation,
              principalId: principal.id,
              ...(principal.delegatedAuthorityRef
                ? { delegatedAuthorityRef: principal.delegatedAuthorityRef }
                : {}),
              ...(options.stepKey
                ? {
                    stepKey: options.stepKey,
                    idempotencyKey: hashKey(
                      t.tenantId,
                      t.taskId,
                      capabilityId,
                      operation,
                      options.stepKey,
                    ),
                  }
                : {}),
              callId,
              ...(span.traceparent ? { traceparent: span.traceparent } : {}),
              signal,
            });
          };
          // Made again as a whole while the store is away (FIX-103): what allowed it a while ago may not hold any more.
          return provider?.repeatable?.(operation)
            ? this.forHandler(signal, call)
            : call();
        });
        return this.contained(executionId, result, hasEffect);
      },
    };
  }
}
