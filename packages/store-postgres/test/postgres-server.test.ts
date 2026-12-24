// FEAT-031: the shared Store conformance suite and adapter checks on a real PostgreSQL server through
// node-postgres. Opt-in: set AGENTROPY_PG_URL (e.g. postgres://postgres:pw@127.0.0.1:55432/agentropy); without it
// the suite is skipped and the offline guard stays in force. Every store gets its own schema, dropped afterwards.
import { NOOP_TELEMETRY, type Store, type StoreTx } from '@agentropy/core';
import {
  allowNetwork,
  defineStoreConformance,
  endpointOf,
} from '@agentropy/testkit';
import pg from 'pg';
import { afterAll, describe, expect, it } from 'vitest';
import {
  PostgresStore,
  type PgClient,
  type PgPool,
  type PostgresStoreOptions,
} from '../src/index.js';

const URL = process.env['AGENTROPY_PG_URL'];
if (URL) allowNetwork([endpointOf(URL, 5432)]); // explicit opt-in: only this database
const live = URL ? describe : describe.skip;

const created: string[] = [];
const schemaOf = new WeakMap<Store, string>();
let n = 0;
const pool = () =>
  new pg.Pool({ connectionString: URL, max: 8 }) as unknown as PgPool;

function open(
  schema = `conf_${process.pid}_${Date.now().toString(36)}_${n++}`,
  options: Partial<PostgresStoreOptions> = {},
) {
  const s = new PostgresStore({
    pool: pool(),
    schema,
    ownsConnection: true,
    ...options,
  });
  schemaOf.set(s, schema);
  if (!created.includes(schema)) created.push(schema);
  return s;
}

defineStoreConformance({ describe: live, it, expect }, 'postgres (server)', {
  create: async () => open(),
  reopen: async (s) => {
    await s.close();
    return open(schemaOf.get(s)!);
  },
});

live('PostgresStore on a server', () => {
  afterAll(async () => {
    const admin = new pg.Pool({ connectionString: URL, max: 1 });
    for (const schema of created)
      await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await admin.end();
  });

  /** W concurrent transactions that each increment one hot row and insert their own row. */
  async function contend(W: number, options?: Partial<PostgresStoreOptions>) {
    const s = open(undefined, options);
    await s.transaction((tx) => tx.insert('checkpoints', 'counter', { n: 0 }));
    const outcomes = await Promise.allSettled(
      Array.from({ length: W }, (_, i) =>
        s.transaction(async (tx) => {
          const c = (await tx.get<{ n: number }>('checkpoints', 'counter'))!;
          await tx.update('checkpoints', 'counter', c.revision, {
            n: c.value.n + 1,
          });
          await tx.insert('effects', `e${i}`, { taskId: 't', i });
        }),
      ),
    );
    const [counter, effects] = await s.transaction(
      async (tx) =>
        [
          await tx.get<{ n: number }>('checkpoints', 'counter'),
          await tx.find<{ i: number }>('effects', {}),
        ] as const,
    );
    await s.close();
    const committed = outcomes.filter((o) => o.status === 'fulfilled').length;
    const failures = outcomes
      .filter((o): o is PromiseRejectedResult => o.status === 'rejected')
      .map((o) => o.reason as { code?: string; details?: { reason?: string } });
    return { committed, failures, counter, effects };
  }

  it('contention within the pool size: every transaction commits once and seq stays unique', async () => {
    const r = await contend(8);
    expect(r.failures).toEqual([]);
    expect(r.counter?.value.n).toBe(8);
    expect(r.counter?.revision).toBe(9);
    expect(r.effects.length).toBe(8);
    expect(new Set(r.effects.map((e) => e.seq)).size).toBe(8);
  }, 60_000);

  it('a reader paging with afterSeq while writers insert concurrently never skips a row (FEAT-032.3)', async () => {
    const s = open();
    const W = 8;
    const PER = 15;
    let writing = true;
    const writers = Promise.all(
      Array.from({ length: W }, async (_, w) => {
        for (let i = 0; i < PER; i++)
          await s.transaction(async (tx) => {
            await tx.insert('outbox', `w${w}-${i}-a`, { w, i });
            // Hold the transaction open for a moment so commits interleave with other writers' allocations.
            await new Promise((r) => setTimeout(r, Math.random() * 3));
            await tx.insert('outbox', `w${w}-${i}-b`, { w, i });
          });
      }),
    ).finally(() => (writing = false));
    const seen: string[] = [];
    let cursor = 0;
    for (;;) {
      const done = !writing;
      const page = await s.transaction((tx) =>
        tx.find('outbox', { afterSeq: cursor, orderBy: 'seq' }),
      );
      for (const d of page) seen.push(d.id);
      cursor = page.at(-1)?.seq ?? cursor;
      if (done && page.length === 0) break;
    }
    await writers;
    expect(seen).toHaveLength(2 * W * PER);
    expect(new Set(seen).size).toBe(2 * W * PER);
    await s.close();
  });

  it('writers that insert concurrently do not conflict on the sequence (FEAT-032.3)', async () => {
    const counted: string[] = [];
    const telemetry = {
      ...NOOP_TELEMETRY,
      count: (name: string, _n: number, attrs?: Record<string, unknown>) =>
        void counted.push(String(attrs?.['agentropy.store.outcome'])),
    };
    const schema = `conf_${process.pid}_${Date.now().toString(36)}_${n++}`;
    created.push(schema);
    const s = new PostgresStore({
      pool: pool(),
      schema,
      ownsConnection: true,
      telemetry,
    });
    await Promise.all(
      Array.from({ length: 8 }, (_, w) =>
        s.transaction(async (tx) => {
          for (let i = 0; i < 5; i++)
            await tx.insert('effects', `w${w}-${i}`, { w, i });
        }),
      ),
    );
    // Disjoint inserts used to collide on the counter row and be retried; now none are.
    expect(counted).toEqual([]);
    const rows = await s.transaction((tx) => tx.find('effects', {}));
    expect(new Set(rows.map((r) => r.seq)).size).toBe(40);
    await s.close();
  });

  it('a buffered update overtaken by a concurrent writer is retried, never lost (FEAT-032.2)', async () => {
    const s = open();
    await s.transaction((tx) => tx.insert('tasks', 'hot', { status: 'new' }));
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let attempts = 0;
    const slow = s.transaction(async (tx) => {
      attempts++;
      const t = (await tx.get<{ status: string }>('tasks', 'hot'))!;
      await tx.update('tasks', 'hot', t.revision, {
        status: `${t.value.status}+slow`,
      });
      await gate;
    });
    await s.transaction(async (tx) => {
      const t = (await tx.get<{ status: string }>('tasks', 'hot'))!;
      await tx.update('tasks', 'hot', t.revision, {
        status: `${t.value.status}+fast`,
      });
    });
    release();
    await slow;
    const final = await s.transaction((tx) => tx.get('tasks', 'hot'));
    expect(attempts).toBe(2);
    expect([final?.revision, final?.value]).toEqual([
      3,
      { status: 'new+fast+slow' },
    ]);
    await s.close();
  });

  it('FIX-096: transactions that queue see what the one before them committed, and do not conflict', async () => {
    let conflicts = 0;
    const r = await contend(16, {
      serializeRetriesAfter: 0, // every transaction queues from its first try
      telemetry: { ...NOOP_TELEMETRY, count: () => void conflicts++ },
    });
    expect([r.committed, r.counter?.value.n, conflicts]).toEqual([16, 16, 0]);
  }, 60_000);

  it('contention far beyond the pool size: with the default bound every transaction commits once', async () => {
    const r = await contend(40);
    expect(r.failures).toEqual([]);
    expect(r.counter?.value.n).toBe(40);
    expect(r.effects.length).toBe(40);
  }, 60_000);

  it('a hot row beyond the retry bound fails StaleRevision, never a lost or partial write', async () => {
    const r = await contend(40, { maxRetries: 3 });
    // Each transaction either committed whole or failed with the typed serialization error.
    for (const f of r.failures)
      expect([f.code, f.details?.reason]).toEqual([
        'StaleRevision',
        'serialization',
      ]);
    expect(r.counter?.value.n).toBe(r.committed);
    expect(r.effects.length).toBe(r.committed);
    expect(r.committed).toBeGreaterThanOrEqual(4);
  }, 60_000);

  /** Ends the server's side of every connection of an application, as a restart does. */
  async function terminate(applicationName: string) {
    const admin = new pg.Client({ connectionString: URL });
    await admin.connect();
    const { rowCount } = await admin.query(
      'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name = $1',
      [applicationName],
    );
    await admin.end();
    return rowCount;
  }

  /** A store over a real pool whose connections can be told apart on the server. */
  function named(options: Partial<PostgresStoreOptions> = {}) {
    const schema = `conf_${process.pid}_${Date.now().toString(36)}_${n++}`;
    created.push(schema);
    const idle: Error[] = [];
    const p = new pg.Pool({
      connectionString: URL,
      max: 4,
      application_name: schema,
    });
    p.on('error', (err) => idle.push(err));
    const store = new PostgresStore({
      pool: p as unknown as PgPool,
      schema,
      ownsConnection: true,
      ...options,
    });
    return { store, pool: p, schema, idle };
  }

  it('FIX-093: a connection the server ends in the middle of a transaction fails that transaction, not the process', async () => {
    const s = named();
    await s.store.transaction((tx) => tx.insert('sessions', 'before', {}));
    const err: unknown = await s.store
      .transaction(async (tx) => {
        await tx.insert('sessions', 'lost', {});
        expect(await terminate(s.schema)).toBe(1);
        await new Promise((r) => setTimeout(r, 50)); // the client hears of it between two statements
        await tx.get('sessions', 'before');
      })
      .catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'ProviderUnavailable', retryable: true });
    // A statement on its way when it happens fails the same way.
    const asleep = s.store
      .transaction(async (tx) => {
        await tx.get('sessions', 'before');
        const slow = s.pool.query('SELECT pg_sleep(30)'); // another connection of the pool, busy
        const failed = slow.catch((e: { code?: string }) => e.code);
        await new Promise((r) => setTimeout(r, 50));
        expect(await terminate(s.schema)).toBe(2);
        expect(await failed).toBe('57P01');
        return tx.get('sessions', 'before');
      })
      .catch((e: { code?: string }) => e.code);
    expect(await asleep).toBe('ProviderUnavailable');
    // The pool has let the dead connections go; the next transaction gets a new one.
    await s.store.transaction((tx) => tx.insert('sessions', 'after', {}));
    expect(
      (await s.store.transaction((tx) => tx.find('sessions', {}))).map(
        (d) => d.id,
      ),
    ).toEqual(['before', 'after']);
    expect(s.pool.totalCount).toBe(1);
    await s.store.close();
  }, 30_000);

  it('FIX-093: a lone client whose driver gives up a statement commits nothing of that transaction later', async () => {
    const schema = `lone_${process.pid}_${Date.now().toString(36)}`;
    created.push(schema);
    const client = new pg.Client({ connectionString: URL, query_timeout: 300 });
    await client.connect();
    const store = new PostgresStore({
      client: client as unknown as PgClient,
      schema,
    });
    await store.transaction((tx) => tx.insert('sessions', 'before', {}));
    const other = new pg.Client({ connectionString: URL });
    await other.connect();
    await other.query('BEGIN');
    await other.query(
      `LOCK TABLE "${schema}".c_tasks IN ACCESS EXCLUSIVE MODE`,
    );
    const code = (p: Promise<unknown>) =>
      p.then(
        () => 'committed',
        (e: { code?: string }) => e.code,
      );
    expect(
      await code(
        store.transaction(async (tx) => {
          await tx.insert('sessions', 'half', {});
          await tx.find('sessions', {}); // the insert is sent before it
          await tx.get('tasks', 'x'); // waits for the lock
        }),
      ),
    ).toBe('ProviderUnavailable');
    // The server is still busy with that read: ROLLBACK has not got through either.
    expect(
      await code(store.transaction((tx) => tx.insert('sessions', 'early', {}))),
    ).toBe('ProviderUnavailable');
    await other.query('COMMIT');
    await other.end();
    await store.transaction((tx) => tx.insert('sessions', 'after', {}));
    expect(
      (await store.transaction((tx) => tx.find('sessions', {}))).map(
        (d) => d.id,
      ),
    ).toEqual(['before', 'after']);
    await client.end();
  });

  it('FIX-093: the rows a vanished worker has locked are free again when its silence has lasted too long', async () => {
    const s = named({ statementTimeoutMs: 500, lockTimeoutMs: 200 });
    await s.store.transaction((tx) => tx.insert('sessions', 'row', { n: 0 }));
    const bump = async (tx: StoreTx) => {
      const d = (await tx.get<{ n: number }>('sessions', 'row'))!;
      await tx.update('sessions', 'row', d.revision, { n: d.value.n + 1 });
    };
    let locked!: () => void;
    const holding = new Promise<void>((r) => (locked = r));
    const vanished = s.store
      .transaction(async (tx) => {
        await bump(tx);
        await tx.find('sessions', {}); // sends the update
        locked();
        await new Promise((r) => setTimeout(r, 7_000)); // and is never heard of again
        await tx.get('sessions', 'row');
      })
      .catch((e: { code?: string }) => e.code);
    await holding;
    const since = Date.now();
    expect(
      await s.store.transaction(bump).catch((e: { code?: string }) => e.code),
    ).toBe('Timeout');
    for (;;) {
      const waits = await s.store.transaction(bump).then(
        () => false,
        () => true,
      );
      if (!waits) break;
    }
    expect(Date.now() - since).toBeGreaterThan(5_000);
    expect(Date.now() - since).toBeLessThan(6_500);
    expect(await vanished).toBe('ProviderUnavailable');
    expect(
      (
        await s.store.transaction((tx) =>
          tx.get<{ n: number }>('sessions', 'row'),
        )
      )?.value.n,
    ).toBe(1);
    await s.store.close();
  }, 30_000);
});
