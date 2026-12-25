// FIX-093: started workers on one store that goes away again and again, in simulated time. What store-outage.test.ts
// checks case by case has to hold in whatever order things happen: answers get lost, commits land after their connection
// has gone, ticks overlap, handlers hang, tasks are cancelled. The handlers make calls meanwhile, and each has its effect
// once (FIX-101, FIX-103). Every run follows from its seed.
import {
  AgentropyError,
  BUILTIN_PROFILES,
  MemoryStore,
  isAgentropyError,
  type AgentDefinition,
  type Store,
  type StoreTx,
  type WorkflowEngine,
} from '@agentropy/core';
import { FakePolicy } from '@agentropy/testkit';
import { describe, expect, it, vi } from 'vitest';
import { createLocalApp } from '../src/app.js';
import type {
  OutboxRecord,
  StoredExecution,
  TaskRecord,
} from '../src/task-service.js';
import { alice } from './harness.js';

const LEASE_MS = 1_000;
const TASKS = 8;
const SEEDS = 8;

interface Scenario {
  workers: number;
  /** A handler works for up to this long, */
  workMs: number;
  /** and its calls may take this long (a lease by default) before it is stopped. An outage does not count. */
  callsMs?: number;
  outages: number;
  /** An outage lasts up to this long, */
  downMs: number;
  /** then the store answers for this long, or up to twice as long, */
  upMs: number;
  /** and a worker hears of it up to this much later. */
  jitterMs: number;
  /** Chance that the answer to a transaction is lost, */
  lost?: number;
  /** and that it is committed after that, up to 1.5 leases later. */
  late?: number;
  /** Chance that a handler ignores its signal and never returns. */
  hung?: number;
  /** Chance that a task is cancelled at some time. */
  cancelled?: number;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Random numbers that repeat (mulberry32). */
function randomFrom(seed: number): () => number {
  let s = Math.imul(seed, 0x9e3779b1);
  return () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), s | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
}

/** A database where a commit can land late. Whoever writes meanwhile waits, as for a row lock, and then runs again. */
function database() {
  const store = new MemoryStore();
  let landing: Promise<void> | undefined;
  const transaction = async <T>(
    fn: (tx: StoreTx) => Promise<T>,
    lateMs?: number,
  ): Promise<T> => {
    for (;;) {
      const undone = Symbol('undone');
      const writes: ((tx: StoreTx) => Promise<unknown>)[] = [];
      let value!: T;
      try {
        await store.transaction(async (tx) => {
          const write = <R>(w: (tx: StoreTx) => Promise<R>) => {
            writes.push(w);
            return w(tx);
          };
          value = await fn({
            ...tx,
            insert: (c, id, v) => write((x) => x.insert(c, id, v)),
            update: (c, id, r, v) => write((x) => x.update(c, id, r, v)),
            remove: (c, id, r) => write((x) => x.remove(c, id, r)),
          });
          if (writes.length && (landing || lateMs !== undefined)) throw undone;
        });
        return value;
      } catch (err) {
        if (err !== undone) throw err;
      }
      if (landing) {
        await landing;
        continue;
      }
      landing = sleep(lateMs!)
        .then(() =>
          store.transaction(async (tx) => {
            for (const w of writes) await w(tx);
          }),
        )
        .finally(() => (landing = undefined));
      return value;
    }
  };
  return { store, transaction };
}

const definition: AgentDefinition = {
  id: 'job',
  version: '1.0.0',
  displayName: 'job',
  profile: { id: 'task', version: '1.0.0' },
  implementation: {
    providerId: 'native-ts',
    providerVersion: '1.0.0',
    artifact: { id: 'job', version: '1.0.0' },
  },
  capabilities: ['workflow', 'notification'].map((id) => ({
    id,
    versionRange: '^1.0.0',
  })),
  inputSchema: true,
  runtimeRequirements: { guarantees: [] },
  policyRef: { id: 'default', version: '1.0.0' },
  retryPolicy: {
    maxAttempts: 30,
    backoff: { initialMs: 10, maxMs: 10, multiplier: 1 },
  },
};

/** Runs the scenario until every task has ended, at most two simulated minutes, and stops the workers. */
async function simulate(o: Scenario, seed: number) {
  const random = randomFrom(seed);
  const start = Date.parse('2026-12-24T00:00:00.000Z');
  const time = () => Date.now() - start;
  vi.useFakeTimers({
    now: start,
    toFake: [
      'setTimeout',
      'clearTimeout',
      'setInterval',
      'Date',
      'performance',
    ],
  });
  try {
    const db = database();
    const outages: { from: number; back: number[] }[] = [];
    for (let i = 0, at = random() * LEASE_MS; i < o.outages; i++) {
      const to = at + random() * o.downMs;
      const back = Array.from(
        { length: o.workers },
        () => to + random() * o.jitterMs,
      );
      outages.push({ from: at, back });
      at = to + o.upMs * (1 + random());
    }
    const connection = (worker: number): Store => {
      const down = () =>
        outages.some((x) => time() >= x.from && time() < x.back[worker]!);
      const gone = () =>
        new AgentropyError('ProviderUnavailable', 'Database unavailable', {
          details: { kind: 'store' },
        });
      return {
        durability: 'durable-execution', // simulated, too
        close: () => Promise.resolve(),
        transaction: async (fn) => {
          await sleep(random() * 4);
          if (down()) {
            await sleep(random() * 60);
            throw gone();
          }
          const late = random() < (o.late ?? 0);
          const value = await db.transaction(
            fn,
            late ? random() * 1.5 * LEASE_MS : undefined,
          );
          await sleep(random() * 4);
          if (late || down() || random() < (o.lost ?? 0)) throw gone();
          return value;
        },
      };
    };

    const starts = new Map<string, number>();
    /** How often each step was done at an engine that ignores idempotency keys. */
    const steps = new Map<string, number>();
    const engine: WorkflowEngine = {
      id: 'forgetful',
      start: async (_workflow, _input, { idempotencyKey }) => {
        const n = (steps.get(idempotencyKey) ?? 0) + 1;
        steps.set(idempotencyKey, n);
        await sleep(random() * 100);
        return { runId: `${idempotencyKey}:${n}`, state: 'running' };
      },
      status: () => Promise.reject(new Error('unused')),
      onFinished: () => undefined,
    };
    const app = (store: Store) => {
      const a = createLocalApp({
        store,
        pdp: new FakePolicy(),
        profiles: BUILTIN_PROFILES,
        workflow: engine,
        limits: {
          poolSize: 3,
          leaseMs: LEASE_MS,
          cancelGraceMs: 100,
          maxActivationMs: o.workMs + (o.callsMs ?? LEASE_MS),
        },
      });
      a.define(definition, {
        handle: async (inv, ctx) => {
          starts.set(inv.executionId, (starts.get(inv.executionId) ?? 0) + 1);
          if (random() < (o.hung ?? 0)) await new Promise<never>(() => {});
          await sleep(random() * o.workMs);
          const step = `${inv.activation}`;
          await Promise.all([
            ctx.progress.report({ message: step }),
            ctx.capabilities.invoke(
              'workflow',
              'start',
              { workflow: 'w' },
              { stepKey: step },
            ),
            ctx.capabilities.invoke(
              'notification',
              'notify',
              { severity: 'low', title: 't', body: step },
              { stepKey: step },
            ),
          ]);
          if (inv.activation > 2 || random() < 0.5)
            return { kind: 'completed', output: null };
          const at = new Date(Date.now() + random() * 500).toISOString();
          return {
            kind: 'waiting',
            checkpoint: inv.activation,
            wakeup: { anyOf: [{ kind: 'timer', at }] },
          };
        },
      });
      return a;
    };

    const client = app({ ...connection(0), transaction: db.transaction });
    const { id } = await client.createInstance(
      {
        definition: { id: definition.id, version: definition.version },
        ownerId: alice.id,
        idempotencyKey: 'i',
      },
      alice,
    );
    for (let i = 0; i < TASKS; i++)
      void sleep(random() * 2 * LEASE_MS).then(async () => {
        const { taskId } = await client.delegate(
          {
            target: { instanceId: id },
            input: null,
            idempotencyKey: `k${i}`,
            correlationId: `k${i}`,
          },
          alice,
        );
        if (random() >= (o.cancelled ?? 0)) return;
        await sleep(random() * 5 * LEASE_MS);
        await client.cancel(taskId, alice).catch((err: unknown) => {
          if (!isAgentropyError(err, 'InvalidState')) throw err; // it had completed
        });
      });

    const workers = Array.from({ length: o.workers }, (_, w) =>
      app(connection(w)),
    );
    const stops = workers.map((w) => w.start(50));
    const all = () =>
      db.store.transaction(async (tx) => ({
        tasks: await tx.find<TaskRecord>('tasks', {}),
        executions: await tx.find<StoredExecution>('executions', {}),
      }));
    const count = async (...statuses: string[]) =>
      (await all()).tasks.filter((t) => statuses.includes(t.value.status))
        .length;
    const ended = () => count('completed', 'failed', 'cancelled');
    // A host may call tick() beside the loop, also twice at once. More would pile up while the store is slow, until
    // hundreds of them wait for it.
    const beside = workers.map(() => 0);
    const tick = (w: number) => {
      if (beside[w]! > 1) return;
      beside[w]!++;
      void workers[w]!.runtime.tick()
        .catch(() => undefined)
        .finally(() => beside[w]!--);
    };
    while (time() < 120_000 && (await ended()) < TASKS)
      for (let i = 0; i < 20; i++) {
        for (const w of workers.keys())
          for (let n = random() < 0.1 ? 2 * random() : 0; n > 0; n--) tick(w);
        await vi.advanceTimersByTimeAsync(5);
      }

    const { executions } = await all();
    const events = (type: string) =>
      db.store.transaction(
        async (tx) =>
          (await tx.find<OutboxRecord>('outbox', {})).filter(
            (e) => e.value.type === type,
          ).length,
      );
    const result = {
      completed: await count('completed'),
      cancelled: await count('cancelled'),
      startedTwice: [...starts.values()].filter((n) => n > 1).length,
      retries: executions.filter((e) => e.value.attempt > 1).length,
      // Every activation makes three calls; how many of each were made too often (or never)?
      extraSteps: [...steps.values()].reduce((sum, n) => sum + n - 1, 0),
      extraNotifications: (await events('notificationCreated')) - steps.size,
      extraProgress: (await events('agentProgressUpdated')) - steps.size,
    };
    // A worker that stops lets its calls end and then gives up its leases, for which it may have to wait for others.
    let running = stops.length;
    for (const stop of stops) void stop({ drainMs: 0 }).then(() => running--);
    for (let i = 0; i < 60 && running; i++)
      await vi.advanceTimersByTimeAsync(LEASE_MS);
    return { ...result, running };
  } finally {
    vi.useRealTimers();
  }
}

const seeds = Array.from({ length: SEEDS }, (_, i) => i + 1);
const undisturbed = {
  completed: TASKS,
  cancelled: 0,
  startedTwice: 0,
  retries: 0,
  extraSteps: 0,
  extraNotifications: 0,
  extraProgress: 0,
  running: 0,
};

describe('workers on a store that goes away again and again (FIX-093)', () => {
  it.each(seeds)(
    'one worker, lost answers and late commits: every task completes in its first attempt (seed %i)',
    async (seed) => {
      const o: Scenario = {
        workers: 1,
        workMs: 1_000,
        // A late commit holds up whoever writes, as a row lock does, and several can follow each other. That is no
        // outage, so it counts. Without a limit, 40 seeds took up to 9 s for it.
        callsMs: 20_000,
        outages: seed % 4,
        downMs: 4_000,
        upMs: 1_000,
        jitterMs: 200,
        lost: 0.03,
        late: 0.05,
      };
      expect(await simulate(o, seed)).toEqual(undisturbed);
    },
  );

  it.each(seeds)(
    'three workers that are back before their lease is over: likewise (seed %i)',
    async (seed) => {
      const o: Scenario = {
        workers: 3,
        workMs: 2_000,
        // A waiting call asks again after up to 1 s. If the store has been back meanwhile and has gone again, that time
        // counts although the call got nothing out of it, now and then more than once in a row.
        callsMs: 3_000,
        outages: 12,
        downMs: 5_000,
        upMs: 800,
        jitterMs: 600,
      };
      expect(await simulate(o, seed)).toEqual(undisturbed);
    },
  );

  it.each(seeds)(
    'everything at once, with hung handlers and cancelled tasks: every task ends, and no execution starts twice (seed %i)',
    async (seed) => {
      const o: Scenario = {
        workers: 3,
        workMs: 1_000,
        outages: 6,
        downMs: 3_000,
        upMs: 300,
        jitterMs: 1_500,
        lost: 0.03,
        late: 0.05,
        hung: 0.15,
        cancelled: 0.3,
      };
      const { completed, cancelled, startedTwice, running } = await simulate(
        o,
        seed,
      );
      expect([completed + cancelled, startedTwice, running]).toEqual([
        TASKS,
        0,
        0,
      ]);
    },
  );
});
