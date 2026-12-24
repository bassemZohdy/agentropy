// FIX-093: what a worker does while the store does not answer (a database restart or failover) and after it. Work in
// progress waits for the store instead of being lost or run again, whatever answer the outage swallowed and however the
// ticks overlap; and a worker that saw the outage gives the others time to renew the leases that ran out during it.
// FIX-095: a retried activation still knows what woke it.
import {
  AgentropyError,
  BUILTIN_PROFILES,
  type AgentInvocation,
  type Store,
  type StoreTx,
  type WakeupRequest,
} from '@agentropy/core';
import { FakePolicy } from '@agentropy/testkit';
import { describe, expect, it, vi } from 'vitest';
import { createLocalApp } from '../src/app.js';
import { DEFAULT_RETRY, type StoredExecution } from '../src/task-service.js';
import { alice, harness, sqliteTempStore } from './harness.js';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const unavailable = (details?: Record<string, unknown>) =>
  new AgentropyError('ProviderUnavailable', 'Database unavailable', {
    ...(details ? { details } : {}),
  });

/**
 * One worker's way to a store: it can be cut, something can happen at a certain transaction or right after a certain
 * write is committed, and a commit can be held back.
 */
function connection(inner: Store = sqliteTempStore()) {
  let failure: (() => Error) | undefined;
  let hook: { write: string; then: () => void } | undefined;
  let next: { n: number; then: () => void | Promise<void> } | undefined;
  let held: { write: string; commit: () => Promise<unknown> } | undefined;
  const store: Store = {
    durability: inner.durability,
    close: () => inner.close(),
    transaction: async (fn) => {
      if (next && --next.n === 0) {
        const { then } = next;
        next = undefined;
        await then();
      }
      if (failure) throw failure();
      const writes: string[] = [];
      const hold = Symbol('held back');
      const result = await inner
        .transaction(async (tx) => {
          const watched: StoreTx = {
            ...tx,
            update: (c, id, revision, value) => {
              const { state, status } = value as Record<string, unknown>;
              writes.push(`${c}:${String(state ?? status)}`);
              return tx.update(c, id, revision, value);
            },
          };
          const value = await fn(watched);
          if (held && writes.includes(held.write)) throw hold;
          return value;
        })
        .catch((err: unknown) => {
          if (err !== hold) throw err;
          held!.commit = () => inner.transaction(fn);
          held = undefined;
          throw unavailable();
        });
      if (hook && writes.includes(hook.write)) {
        const { then } = hook;
        hook = undefined;
        then();
      }
      return result;
    },
  };
  return {
    inner,
    store,
    down: (make: () => Error = unavailable) => void (failure = make),
    up: () => void (failure = undefined),
    /**
     * Runs once after a commit that wrote `<collection>:<state>`; throwing loses the answer to that commit. A lease
     * writes `tasks:running`, and so does nothing else here; `executions:running` can be a renewal, too.
     */
    after: (write: string, then: () => void) => void (hook = { write, then }),
    /** Runs once before the `n`th transaction from now; throwing makes that one fail. */
    before: (n: number, then: () => void | Promise<void>) =>
      void (next = { n, then }),
    /** The next transaction with this write gets no answer, and is committed only when `commit()` is called. */
    hold: (write: string) =>
      (held = { write, commit: () => Promise.reject(new Error('not sent')) }),
  };
}

type Harness = ReturnType<typeof harness>;
const executions = async (h: Harness, taskId: string) =>
  (
    await h.store.transaction((tx) =>
      tx.find<StoredExecution>('executions', { where: { taskId } }),
    )
  ).map((e) => [e.value.state, e.value.activation, e.value.attempt]);
const status = async (h: Harness, taskId: string) =>
  (await h.tasks.getTask(taskId, alice)).status;
const submit = async (h: Harness, definition: string) =>
  (await h.delegate((await h.instance(definition)).id, {}, definition)).taskId;

describe('work in progress outlasts a store that does not answer (FIX-093)', () => {
  it.each([
    ['is unreachable', unavailable],
    ['answers too late', () => new AgentropyError('Timeout', 'too late')],
    [
      'cannot take the audit record',
      () =>
        new AgentropyError('AuditCommitUnavailable', 'no audit', {
          cause: unavailable(),
        }),
    ],
    [
      'gives up on a conflict',
      () =>
        new AgentropyError('StaleRevision', 'kept conflicting', {
          details: { reason: 'serialization' },
        }),
    ],
  ])(
    'a result finished while the store %s is written once it can be, however long that takes',
    async (_, failure) => {
      const c = connection();
      const reported: string[] = [];
      const h = harness({
        store: c.store,
        runtime: { onError: (e) => reported.push(e.code) },
      });
      let runs = 0;
      h.define('writer', {
        handle: async (inv) => {
          runs++;
          c.down(failure);
          return { kind: 'completed', output: { attempt: inv.attempt } };
        },
      });
      const taskId = await submit(h, 'writer');
      await h.runtime.tick();
      await sleep(400); // far longer than three quick tries
      expect(h.runtime.activeCount).toBe(1);
      h.clock.advanceBy(60_000); // and longer than the lease
      c.up();
      await h.runtime.idle();
      expect(await h.tasks.getResult(taskId, alice)).toEqual({ attempt: 1 });
      expect(await executions(h, taskId)).toEqual([['succeeded', 1, 1]]);
      expect(runs).toBe(1);
      expect(reported).toEqual([failure().code]); // once, not on every try
    },
  );

  it('the wait does not count as activation time', async () => {
    const c = connection();
    const h = harness({ store: c.store, runtime: { maxActivationMs: 40 } });
    h.define('quick', {
      handle: async (inv) => {
        c.down();
        return { kind: 'completed', output: { attempt: inv.attempt } };
      },
    });
    const taskId = await submit(h, 'quick');
    await h.runtime.tick();
    await sleep(250); // maxActivationMs and the grace period have passed several times over
    c.up();
    await h.runtime.idle();
    expect(await h.tasks.getResult(taskId, alice)).toEqual({ attempt: 1 });
  });

  it('a handler does not start before its state has been read, and then runs as the attempt it is', async () => {
    const c = connection();
    const h = harness({ store: c.store });
    const seen: number[] = [];
    h.define('starter', {
      handle: async (inv) => {
        seen.push(inv.attempt);
        return { kind: 'completed', output: null };
      },
    });
    const taskId = await submit(h, 'starter');
    c.after('tasks:running', () => c.down()); // leased, then the store is gone
    await h.runtime.tick();
    await sleep(120);
    expect(seen).toEqual([]);
    c.up();
    await h.runtime.idle();
    expect(seen).toEqual([1]);
    expect(await executions(h, taskId)).toEqual([['succeeded', 1, 1]]);
  });

  it('a task cancelled while its handler waits to start ends without starting it', async () => {
    const c = connection();
    const h = harness({ store: c.store, cancelGraceMs: 5_000 });
    let runs = 0;
    h.define('never', {
      handle: async () => {
        runs++;
        return { kind: 'completed', output: null };
      },
    });
    const taskId = await submit(h, 'never');
    c.after('tasks:running', () => c.down());
    await h.runtime.tick();
    await sleep(60);
    c.up();
    await h.tasks.cancel(taskId, alice);
    await h.runtime.idle();
    expect(runs).toBe(0);
    expect(await status(h, taskId)).toBe('cancelled');
    expect(await executions(h, taskId)).toEqual([['aborted', 1, 1]]);
  });

  it('the fence of a hung handler is written once the store answers, and its place in the pool is free again', async () => {
    const c = connection();
    const h = harness({
      store: c.store,
      cancelGraceMs: 10,
      runtime: { maxActivationMs: 20 },
    });
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    h.define('hung', {
      handle: async (inv) => {
        if (inv.attempt === 1) {
          c.down();
          await gate; // ignores the signal
        }
        return { kind: 'completed', output: { attempt: inv.attempt } };
      },
    });
    const taskId = await submit(h, 'hung');
    await h.runtime.tick();
    await sleep(150);
    expect(h.runtime.activeCount).toBe(1);
    c.up();
    await vi.waitFor(() => expect(h.runtime.activeCount).toBe(0));
    await h.runtime.runUntilIdle();
    expect(await h.tasks.getResult(taskId, alice)).toEqual({ attempt: 2 });
    release();
  });

  it('a result that is waiting for the store is not fenced by a cancel: the task ends cancelled, its execution aborted', async () => {
    const c = connection();
    const h = harness({ store: c.store, cancelGraceMs: 20 });
    h.define('late', {
      handle: async () => {
        c.down();
        return { kind: 'completed', output: null };
      },
    });
    const taskId = await submit(h, 'late');
    await h.runtime.tick();
    await sleep(200); // the next try is 200 ms away or more
    c.up();
    await h.tasks.cancel(taskId, alice);
    await h.runtime.idle();
    expect(await status(h, taskId)).toBe('cancelled');
    expect(await executions(h, taskId)).toEqual([['aborted', 1, 1]]);
  });

  it('a closed store ends the wait: no time will bring it back', async () => {
    const c = connection();
    const reported: string[] = [];
    const h = harness({
      store: c.store,
      runtime: { onError: (e) => reported.push(e.code) },
    });
    h.define('writer', {
      handle: async () => {
        c.down(() => unavailable({ reason: 'closed' }));
        return { kind: 'completed', output: null };
      },
    });
    await submit(h, 'writer');
    await h.runtime.tick();
    await h.runtime.idle();
    expect(reported).toEqual(['ProviderUnavailable']);
  });

  it('a worker that stops during an outage drops its executions instead of failing to stop', async () => {
    const c = connection();
    const reported: string[] = [];
    const h = harness({
      store: c.store,
      runtime: { onError: (e) => reported.push(e.code) },
    });
    h.define('writer', {
      handle: async () => {
        c.down();
        return { kind: 'completed', output: null };
      },
    });
    const taskId = await submit(h, 'writer');
    await h.runtime.tick();
    await vi.waitFor(() => expect(reported).toHaveLength(1));
    expect(await h.runtime.handOver()).toBe(0);
    expect(h.runtime.activeCount).toBe(0);
    c.up();
    await sleep(300); // the result is dropped with it
    expect(await status(h, taskId)).toBe('running');
  });
});

describe('an answer lost with the connection (FIX-093)', () => {
  it('to a lease: the execution starts at the next tick as the attempt it is', async () => {
    const c = connection();
    const h = harness({ store: c.store });
    const seen: number[] = [];
    h.define('starter', {
      handle: async (inv) => {
        seen.push(inv.attempt);
        return { kind: 'completed', output: null };
      },
    });
    const taskId = await submit(h, 'starter');
    c.after('tasks:running', () => {
      throw unavailable();
    });
    await expect(h.runtime.tick()).rejects.toThrow('Database unavailable');
    expect(await status(h, taskId)).toBe('running');
    h.clock.advanceBy(60_000);
    await h.runtime.tick();
    await h.runtime.idle();
    expect(seen).toEqual([1]);
    expect(await executions(h, taskId)).toEqual([['succeeded', 1, 1]]);
  });

  it('to a lease that another worker has recovered since: it is not started here', async () => {
    const inner = sqliteTempStore();
    const c = connection(inner);
    const a = harness({ store: c.store });
    const b = harness({ store: inner });
    const seen: string[] = [];
    for (const [name, h] of [
      ['a', a],
      ['b', b],
    ] as const)
      h.define('starter', {
        handle: async (inv) => {
          seen.push(`${name}${inv.attempt}`);
          return { kind: 'completed', output: null };
        },
      });
    const taskId = await submit(a, 'starter');
    c.after('tasks:running', () => {
      throw unavailable();
    });
    await a.runtime.tick().catch(() => undefined);
    b.clock.advanceBy(1_001);
    await b.runtime.runUntilIdle();
    await a.runtime.runUntilIdle();
    expect(seen).toEqual(['b2']);
    expect(await status(a, taskId)).toBe('completed');
  });

  const once = { retryPolicy: { ...DEFAULT_RETRY, maxAttempts: 1 } };

  it.each([1, 2, 3, 4, 5, 6])(
    'to a lease that is committed late, before access %i of the next tick: the same, and it costs no attempt',
    async (n) => {
      const c = connection();
      const h = harness({ store: c.store });
      const seen: number[] = [];
      h.define(
        'starter',
        {
          handle: async (inv) => {
            seen.push(inv.attempt);
            return { kind: 'completed', output: null };
          },
        },
        once,
      );
      const taskId = await submit(h, 'starter');
      const leasedAt = h.clock.now();
      const at = (timestamp: number) => Object.assign(h.clock, { timestamp });
      const lease = c.hold('tasks:running');
      await expect(h.runtime.tick()).rejects.toThrow('Database unavailable');
      expect(await status(h, taskId)).toBe('assigned');
      at(leasedAt + 1_500); // the lease will have run out when it arrives
      c.before(n, async () => {
        // A database refuses the late commit if the execution has been leased since.
        if ((await executions(h, taskId))[0]![0] !== 'queued') return;
        at(leasedAt);
        await lease.commit();
        at(leasedAt + 1_500);
      });
      await h.runtime.tick();
      await h.runtime.tick();
      await h.runtime.idle();
      expect(seen).toEqual([1]);
      expect(await executions(h, taskId)).toEqual([['succeeded', 1, 1]]);
    },
  );

  it('to a lease: the fence of another handler that gets through first does not take it for lost', async () => {
    const c = connection();
    const h = harness({
      store: c.store,
      cancelGraceMs: 10,
      runtime: { maxActivationMs: 20 },
    });
    const seen: number[] = [];
    h.define('hung', { handle: () => new Promise<never>(() => undefined) });
    h.define(
      'starter',
      {
        handle: async (inv) => {
          seen.push(inv.attempt);
          return { kind: 'completed', output: null };
        },
      },
      once,
    );
    await submit(h, 'hung');
    await h.runtime.tick();
    const taskId = await submit(h, 'starter');
    c.after('tasks:running', () => {
      c.down();
      throw unavailable();
    });
    await expect(h.runtime.tick()).rejects.toThrow('Database unavailable');
    await sleep(60); // the fence of the hung handler waits for the store
    h.clock.advanceBy(1_500); // longer than the lease
    c.up();
    await vi.waitFor(() => expect(h.runtime.activeCount).toBe(0));
    await h.runtime.tick();
    await h.runtime.idle();
    expect(seen).toEqual([1]);
    expect(await executions(h, taskId)).toEqual([['succeeded', 1, 1]]);
  });

  it('to a lease of a task that is cancelled before the next tick: its handler is not called', async () => {
    const c = connection();
    const h = harness({ store: c.store });
    let runs = 0;
    h.define('starter', {
      handle: async () => {
        runs++;
        return { kind: 'completed', output: null };
      },
    });
    const taskId = await submit(h, 'starter');
    c.after('tasks:running', () => {
      throw unavailable();
    });
    await h.runtime.tick().catch(() => undefined);
    await h.tasks.cancel(taskId, alice);
    await h.runtime.tick();
    await h.runtime.idle();
    expect(runs).toBe(0);
    expect(await status(h, taskId)).toBe('cancelled');
  });

  it.each([
    ['fails', false],
    ['is committed without an answer', true],
  ])(
    'ticks that overlap start an execution once, whichever of their accesses %s',
    async (_, committed) => {
      let reached = true;
      for (let n = 1; reached; n++) {
        reached = false; // there are fewer accesses than that
        const c = connection();
        const h = harness({ store: c.store });
        const seen: number[] = [];
        let finish!: () => void;
        const gate = new Promise<void>((r) => (finish = r));
        h.define('long', {
          handle: async (inv) => {
            seen.push(inv.attempt);
            await gate;
            return { kind: 'completed', output: null };
          },
        });
        const taskId = await submit(h, 'long');
        const tick = () =>
          Promise.allSettled([h.runtime.tick(), h.runtime.tick()]);
        c.before(n, () => {
          reached = true;
          if (!committed) throw new AgentropyError('Timeout', 'too late');
          c.after('tasks:running', () => {
            throw unavailable();
          });
        });
        await tick();
        c.before(0, () => undefined);
        await tick();
        // If it was the read of its state that failed, the handler starts a moment later.
        await vi.waitFor(() => expect(seen).not.toEqual([]));
        await tick();
        await sleep(5);
        expect([n, seen]).toEqual([n, [1]]);
        finish();
        await h.runtime.idle();
        expect(await executions(h, taskId)).toEqual([['succeeded', 1, 1]]);
      }
    },
  );

  it('runUntilIdle goes on with what such a task leaves to do', async () => {
    const c = connection();
    const h = harness({ store: c.store });
    const seen: number[] = [];
    h.define(
      'retried',
      {
        handle: async (inv) => {
          seen.push(inv.attempt);
          await sleep(30); // the tick that started it is over by then
          if (inv.attempt === 1) throw new Error('try again');
          return { kind: 'completed', output: null };
        },
      },
      {
        retryPolicy: {
          maxAttempts: 2,
          backoff: { initialMs: 0, maxMs: 0, multiplier: 1 },
        },
      },
    );
    await submit(h, 'retried');
    c.after('tasks:running', () => {
      throw unavailable();
    });
    await h.runtime.tick().catch(() => undefined);
    await h.runtime.runUntilIdle();
    expect(seen).toEqual([1, 2]);
  });

  it('to a result: it stands, and the handler does not run again', async () => {
    const c = connection();
    const h = harness({ store: c.store });
    let runs = 0;
    h.define('writer', {
      handle: async () => ({ kind: 'completed', output: ++runs }),
    });
    const taskId = await submit(h, 'writer');
    c.after('executions:succeeded', () => {
      throw unavailable();
    });
    await h.runtime.tick();
    await h.runtime.idle();
    expect(await h.tasks.getResult(taskId, alice)).toBe(1);
    expect(runs).toBe(1);
  });
});

describe('leases that ran out during an outage (FIX-093)', () => {
  /** Worker `a` runs a handler that waits for `finish`; worker `b` shares the store over a connection of its own. */
  async function twoWorkers(b: { workerId?: string } = {}) {
    const inner = sqliteTempStore();
    const conn = { a: connection(inner), b: connection(inner) };
    let finish!: () => void;
    const gate = new Promise<void>((r) => (finish = r));
    const seen: string[] = [];
    const worker = (name: 'a' | 'b', workerId: string) => {
      const h = harness({ store: conn[name].store, runtime: { workerId } });
      h.define('long', {
        handle: async (inv) => {
          seen.push(`${name}${inv.attempt}`);
          if (name === 'a') await gate;
          return { kind: 'completed', output: `${name}${inv.attempt}` };
        },
      });
      return h;
    };
    const w = { a: worker('a', 'w-a'), b: worker('b', b.workerId ?? 'w-b') };
    const taskId = await submit(w.a, 'long');
    await w.a.runtime.tick();
    await vi.waitFor(() => expect(seen).toEqual(['a1']));
    const advance = (ms: number) => {
      w.a.clock.advanceBy(ms);
      w.b.clock.advanceBy(ms);
    };
    /** Both lose the store for `ms`; `b` notices, and is back first. */
    const outage = async (ms: number) => {
      conn.a.down();
      conn.b.down();
      await expect(w.b.runtime.tick()).rejects.toThrow('Database unavailable');
      advance(ms);
      conn.b.up();
    };
    return { ...w, conn, taskId, seen, finish, advance, outage };
  }

  it('are left to their owner, who renews them and finishes the work', async () => {
    const t = await twoWorkers();
    await t.outage(5_000);
    expect(await t.b.runtime.recoverExpiredLeases()).toBe(0);
    await t.b.runtime.tick();
    t.conn.a.up();
    await t.a.runtime.tick();
    t.advance(999);
    await t.b.runtime.tick();
    t.finish();
    await t.a.runtime.idle();
    expect(await t.a.tasks.getResult(t.taskId, alice)).toBe('a1');
    expect(t.seen).toEqual(['a1']);
  });

  it('are recovered one lease later if the owner is gone', async () => {
    const t = await twoWorkers();
    await t.outage(5_000);
    await t.b.runtime.tick();
    t.advance(999);
    await t.b.runtime.tick();
    expect(await status(t.b, t.taskId)).toBe('running');
    t.advance(1);
    await t.b.runtime.tick();
    await t.b.runtime.idle();
    expect(await t.b.tasks.getResult(t.taskId, alice)).toBe('b2');
  });

  it('are left to their owner after every outage, also when the last one was not long ago', async () => {
    const t = await twoWorkers();
    for (let i = 0; i < 3; i++) {
      await t.outage(5_000);
      await t.b.runtime.tick();
      t.advance(20);
      await t.b.runtime.tick();
      t.conn.a.up();
      await t.a.runtime.tick();
      t.advance(970); // b is not through with the last outage when the next one comes
      await t.a.runtime.tick();
      await t.b.runtime.tick();
    }
    t.finish();
    await t.a.runtime.idle();
    expect(t.seen).toEqual(['a1']);
  });

  it('are left to their owner by a worker that has tried to lease the same execution', async () => {
    const inner = sqliteTempStore();
    const [ca, cb] = [connection(inner), connection(inner)];
    const [a, b] = [harness({ store: ca.store }), harness({ store: cb.store })];
    const seen: string[] = [];
    for (const [name, h] of [
      ['a', a],
      ['b', b],
    ] as const)
      h.define('starter', {
        handle: async (inv) => {
          seen.push(name + inv.attempt);
          return { kind: 'completed', output: null };
        },
      });
    const taskId = await submit(a, 'starter');
    cb.hold('tasks:running'); // never gets there
    await expect(b.runtime.tick()).rejects.toThrow('Database unavailable');
    ca.after('tasks:running', () => {
      throw unavailable();
    });
    await expect(a.runtime.tick()).rejects.toThrow('Database unavailable');
    for (const h of [a, b]) h.clock.advanceBy(1_500); // longer than the lease
    expect(await b.runtime.recoverExpiredLeases()).toBe(0);
    await b.runtime.tick();
    await b.runtime.tick();
    await a.runtime.tick();
    await a.runtime.idle();
    expect(seen).toEqual(['a1']);
    expect(await executions(a, taskId)).toEqual([['succeeded', 1, 1]]);
  });

  it('are recovered even if the store keeps going away: the time it answers adds up, and an outage counts a little', async () => {
    const t = await twoWorkers();
    const recovered = () => t.b.runtime.recoverExpiredLeases();
    let answered = 0;
    await t.outage(5_000);
    expect(await recovered()).toBe(0);
    for (;;) {
      t.advance(200); // answers for 200 ms, then is gone for 5 s
      answered += 200;
      if (await recovered()) break;
      await t.outage(5_000);
      if (await recovered()) break;
    }
    expect(answered).toBe(800); // the outages in between made up for the rest
  });

  it('are recovered although every tick fails later on', async () => {
    const t = await twoWorkers();
    const failing = async () => {
      t.conn.b.before(2, () => {
        throw new AgentropyError('Timeout', 'too late'); // the look succeeds, the outbox query does not
      });
      await expect(t.b.runtime.tick()).rejects.toThrow('too late');
    };
    await failing();
    let ticks = 0;
    while ((await status(t.a, t.taskId)) === 'running' && ticks < 100) {
      t.advance(250);
      await failing();
      ticks++;
    }
    expect(ticks).toBeLessThan(20);
    expect(await status(t.a, t.taskId)).toBe('assigned');
  });

  it('are left alone by a worker whose heartbeat alone noticed the outage', async () => {
    const t = await twoWorkers();
    t.b.define('own', { handle: () => new Promise<never>(() => undefined) });
    await submit(t.b, 'own');
    await t.b.runtime.tick();
    t.conn.b.down();
    await expect(t.b.runtime.renewLeases()).rejects.toThrow(
      'Database unavailable',
    );
    t.conn.b.up();
    t.advance(5_000);
    await t.b.runtime.tick();
    await t.a.runtime.tick();
    t.finish();
    await t.a.runtime.idle();
    expect(t.seen).toEqual(['a1']);
  });

  it('are recovered at once when they are of this worker itself, from before it was restarted', async () => {
    const t = await twoWorkers({ workerId: 'w-a' });
    await t.outage(5_000);
    await t.b.runtime.tick();
    await t.b.runtime.idle();
    expect(await t.b.tasks.getResult(t.taskId, alice)).toBe('b2');
  });

  it('are recovered as ever by a worker whose clock was set back in between', async () => {
    const inner = sqliteTempStore();
    const a = harness({ store: inner });
    const b = harness({ store: inner });
    for (const h of [a, b])
      h.define('once', {
        handle: async (inv) =>
          inv.attempt === 1
            ? new Promise<never>(() => undefined) // its worker is gone
            : { kind: 'completed', output: inv.attempt },
      });
    b.clock.advanceBy(3_600_000);
    await b.runtime.tick();
    Object.assign(b.clock, { timestamp: a.clock.now() });
    const taskId = await submit(a, 'once');
    await a.runtime.tick();
    b.clock.advanceBy(1_001);
    await b.runtime.tick();
    await b.runtime.idle();
    expect(await b.tasks.getResult(taskId, alice)).toBe(2);
  });

  it('are recovered at once by a worker that could reach the store all the time', async () => {
    const t = await twoWorkers();
    t.conn.a.down(); // only the owner is cut off
    t.advance(1_001);
    await t.b.runtime.tick();
    await t.b.runtime.idle();
    expect(await t.b.tasks.getResult(t.taskId, alice)).toBe('b2');
  });

  it('a started worker without work of its own notices the outage too', async () => {
    const inner = sqliteTempStore();
    const conn = { a: connection(inner), b: connection(inner) };
    const seen: string[] = [];
    let finish!: () => void;
    const gate = new Promise<void>((r) => (finish = r));
    const worker = (name: 'a' | 'b') => {
      const app = createLocalApp({
        store: conn[name].store,
        pdp: new FakePolicy(),
        profiles: BUILTIN_PROFILES,
        runtime: { workerId: name },
        limits: { leaseMs: 300, cancelGraceMs: 0 },
      });
      app.define(
        {
          id: 'long',
          version: '1.0.0',
          displayName: 'long',
          profile: { id: 'task', version: '1.0.0' },
          implementation: {
            providerId: 'native-ts',
            providerVersion: '1.0.0',
            artifact: { id: 'long', version: '1.0.0' },
          },
          inputSchema: true,
          runtimeRequirements: { guarantees: [] },
          policyRef: { id: 'default', version: '1.0.0' },
        },
        {
          handle: async (inv) => {
            seen.push(`${name}${inv.attempt}`);
            await gate;
            return { kind: 'completed', output: null };
          },
        },
      );
      return app;
    };
    const a = worker('a');
    const b = worker('b');
    const { id } = await a.createInstance(
      {
        definition: { id: 'long', version: '1.0.0' },
        ownerId: 'alice',
        idempotencyKey: 'i',
      },
      alice,
    );
    const { taskId } = await a.delegate(
      {
        target: { instanceId: id },
        input: {},
        idempotencyKey: 'k',
        correlationId: 'k',
      },
      alice,
    );
    const stopA = a.start(5);
    await vi.waitFor(() => expect(seen).toEqual(['a1']));
    const stopB = b.start(5);
    await vi.waitFor(() =>
      expect(b.schedulerStatus().lastTickAt).toBeDefined(),
    );
    conn.a.down();
    conn.b.down();
    await sleep(400); // longer than the lease
    expect(b.schedulerStatus().consecutiveFailures).toBeGreaterThan(0);
    conn.b.up(); // the worker without work is back first
    await vi.waitFor(() =>
      expect(b.schedulerStatus().consecutiveFailures).toBe(0),
    );
    await sleep(30);
    conn.a.up();
    await sleep(100);
    finish();
    await vi.waitFor(async () =>
      expect((await a.getTask(taskId, alice)).status).toBe('completed'),
    );
    expect(seen).toEqual(['a1']);
    await Promise.all([stopA(), stopB()]);
  });
});

describe('a retried activation knows what woke it (FIX-095)', () => {
  type Seen = [
    AgentInvocation['trigger'],
    number,
    number,
    unknown,
    string | undefined,
  ];
  const seenBy = (inv: AgentInvocation): Seen => [
    inv.trigger,
    inv.activation,
    inv.attempt,
    inv.checkpoint,
    inv.wakeReason?.kind,
  ];

  it('the wake reason comes with every attempt, until the task waits again', async () => {
    const h = harness();
    const seen: Seen[] = [];
    const inOneSecond = () =>
      new Date(Date.parse(h.clock.iso()) + 1_000).toISOString();
    h.define('waiter', {
      handle: async (inv) => {
        seen.push(seenBy(inv));
        if (inv.attempt === 1) throw new Error('try again');
        const wakeup: WakeupRequest | undefined = {
          1: { anyOf: [{ kind: 'timer' as const, at: inOneSecond() }] },
          2: {
            anyOf: [{ kind: 'event' as const, subscription: 'none' }],
            timeoutAt: inOneSecond(),
          },
        }[inv.activation];
        return wakeup
          ? { kind: 'waiting', checkpoint: inv.activation, wakeup }
          : { kind: 'completed', output: null };
      },
    });
    const taskId = await submit(h, 'waiter');
    for (let i = 0; i < 12 && (await status(h, taskId)) !== 'completed'; i++) {
      await h.wakeups.poll();
      await h.runtime.runUntilIdle();
      h.clock.advanceBy(1_000);
    }
    expect(seen).toEqual([
      ['delegation', 1, 1, undefined, undefined],
      ['retry', 1, 2, undefined, undefined],
      ['resume', 2, 1, 1, 'timer'],
      ['retry', 2, 2, 1, 'timer'],
      ['resume', 3, 1, 2, 'timeout'],
      ['retry', 3, 2, 2, 'timeout'],
    ]);
  });

  it('also when the attempt before was lost with its worker', async () => {
    const h = harness();
    const seen: Seen[] = [];
    h.define('waiter', {
      handle: async (inv) => {
        seen.push(seenBy(inv));
        if (inv.activation === 2 && inv.attempt === 1)
          return new Promise<never>(() => undefined); // the worker freezes
        return inv.activation === 2
          ? { kind: 'completed', output: null }
          : {
              kind: 'waiting',
              checkpoint: 'cp',
              wakeup: { anyOf: [{ kind: 'timer', at: h.clock.iso() }] },
            };
      },
    });
    const taskId = await submit(h, 'waiter');
    await h.runtime.runUntilIdle();
    await h.wakeups.poll();
    await h.runtime.tick();
    await vi.waitFor(() => expect(seen).toHaveLength(2));
    await h.runtime.handOver();
    await h.runtime.runUntilIdle();
    expect(await status(h, taskId)).toBe('completed');
    expect(seen.slice(1)).toEqual([
      ['resume', 2, 1, 'cp', 'timer'],
      ['retry', 2, 2, 'cp', 'timer'],
    ]);
  });
});
