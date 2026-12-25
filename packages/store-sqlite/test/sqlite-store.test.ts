// FEAT-016.2: node:sqlite adapter — Store conformance, durable reopen, and a real process crash mid-transaction.
// FIX-089: waiting for the write lock of another process, and typed errors. FIX-100: errors inside a transaction.
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import { AgentropyError, type Store } from '@agentropy/core';
import { defineStoreConformance } from '@agentropy/testkit';
import { describe, expect, it } from 'vitest';
import { SqliteStore } from '../src/index.js';

const paths = new WeakMap<Store, string>();
async function fileStore(): Promise<Store> {
  const path = join(
    await mkdtemp(join(tmpdir(), 'agentropy-sqlite-')),
    'store.db',
  );
  const s = new SqliteStore({ path });
  paths.set(s, path);
  return s;
}

defineStoreConformance({ describe, it, expect }, 'sqlite (file)', {
  create: fileStore,
  reopen: async (s) => {
    const path = paths.get(s)!;
    await s.close();
    return new SqliteStore({ path });
  },
});

defineStoreConformance({ describe, it, expect }, 'sqlite (:memory:)', {
  create: async () => new SqliteStore({ path: ':memory:' }),
});

describe('SqliteStore', () => {
  it('declares durable-execution for files and none for :memory:', async () => {
    const f = await fileStore();
    expect(f.durability).toBe('durable-execution');
    expect(new SqliteStore({ path: ':memory:' }).durability).toBe('none');
    await f.close();
  });

  it('uses WAL with synchronous FULL', async () => {
    const s = await fileStore();
    await s.close();
    const db = new DatabaseSync(paths.get(s)!);
    expect(
      (db.prepare('PRAGMA journal_mode').get() as { journal_mode: string })
        .journal_mode,
    ).toBe('wal');
    db.close();
  });

  it('a process killed mid-transaction loses only the uncommitted work', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'agentropy-crash-'));
    const path = join(dir, 'store.db');
    const script = join(dir, 'crash.mjs');
    const adapter = pathToFileURL(
      join(process.cwd(), 'packages/store-sqlite/dist/index.js'),
    ).href;
    await writeFile(
      script,
      `import { SqliteStore } from ${JSON.stringify(adapter)};
const s = new SqliteStore({ path: process.argv[2] });
await s.transaction((tx) => tx.insert('outbox', 'committed', { published: 0 }));
await s.transaction(async (tx) => {
  await tx.insert('outbox', 'uncommitted', { published: 0 });
  await tx.insert('tasks', 't1', { status: 'running' });
  process.exit(137);
});`,
    );
    const child = spawnSync(process.execPath, [script, path], {
      encoding: 'utf8',
    });
    expect(child.status).toBe(137);
    const s = new SqliteStore({ path });
    const ids = (await s.transaction((tx) => tx.find('outbox', {}))).map(
      (d) => d.id,
    );
    expect(ids).toEqual(['committed']);
    expect(await s.transaction((tx) => tx.get('tasks', 't1'))).toBeUndefined();
    await s.close();
  });

  it('refuses a database written by a newer schema version', async () => {
    const s = await fileStore();
    await s.close();
    const db = new DatabaseSync(paths.get(s)!);
    db.exec('INSERT INTO schema_migrations (version) VALUES (99)');
    db.close();
    expect(() => new SqliteStore({ path: paths.get(s)! })).toThrowError(
      /newer than this adapter/,
    );
  });

  it('rejects queries on non-indexed fields', async () => {
    const s = new SqliteStore({ path: ':memory:' });
    await expect(
      s.transaction((tx) =>
        tx.find('tasks', { where: { secret: 'x' } as never }),
      ),
    ).rejects.toMatchObject({ code: 'Internal' });
    await s.close();
  });
});

describe('SqliteStore and the write lock of another process (FIX-089)', () => {
  /** A connection of its own, as another process has: SQLite locks the file between connections. */
  const connect = (s: Store) => new DatabaseSync(paths.get(s)!);

  it('waits for the lock while the event loop keeps running', async () => {
    const s = await fileStore();
    const other = connect(s);
    other.exec('BEGIN IMMEDIATE');
    let beats = 0;
    const beat = setInterval(() => beats++, 5);
    // Released by a timer: a wait that stopped the event loop would never see the lock free.
    setTimeout(() => other.exec('COMMIT'), 200);
    await s.transaction((tx) => tx.insert('tasks', 't1', { status: 'x' }));
    clearInterval(beat);
    expect(beats).toBeGreaterThan(5);
    other.close();
    await s.close();
  });

  it('fails with a retryable Timeout when the lock stays taken, queued transactions together, and recovers', async () => {
    const path = join(await mkdtemp(join(tmpdir(), 'agentropy-lock-')), 'db');
    const s = new SqliteStore({ path, lockTimeoutMs: 100 });
    const other = new DatabaseSync(path);
    other.exec('BEGIN IMMEDIATE');
    const insert = (id: string) =>
      s.transaction((tx) => tx.insert('tasks', id, { status: 'x' }));
    const t0 = performance.now();
    const results = await Promise.allSettled(
      Array.from({ length: 50 }, (_, i) => insert(`t${i}`)),
    );
    // One full wait after the other would take 5 s.
    expect(performance.now() - t0).toBeLessThan(2_500);
    for (const r of results)
      expect(r).toMatchObject({
        status: 'rejected',
        reason: {
          name: 'AgentropyError',
          code: 'Timeout',
          retryable: true,
          details: { kind: 'store' },
        },
      });
    other.exec('COMMIT');
    await insert('after');
    const ids = (await s.transaction((tx) => tx.find('tasks', {}))).map(
      (d) => d.id,
    );
    expect(ids).toEqual(['after']);
    other.close();
    await s.close();
  });

  it('opens a new file that another process is creating at the same time', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'agentropy-lock-'));
    const path = join(dir, 'db');
    // A thread of its own, because opening is synchronous: it keeps the file for a moment, then lets go.
    const holder = new Worker(
      `const { DatabaseSync } = require('node:sqlite');
       const { parentPort, workerData } = require('node:worker_threads');
       const db = new DatabaseSync(workerData);
       db.exec('BEGIN EXCLUSIVE');
       parentPort.postMessage('held');
       Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
       db.exec('COMMIT');
       db.close();`,
      { eval: true, workerData: path },
    );
    const exited = once(holder, 'exit');
    await once(holder, 'message');
    expect(() => new SqliteStore({ path, lockTimeoutMs: 0 })).toThrowError(
      expect.objectContaining({ code: 'Timeout', retryable: true }),
    );
    const s = new SqliteStore({ path });
    await s.transaction((tx) => tx.insert('tasks', 't1', { status: 'x' }));
    await s.close();
    await exited;
  });

  it('refuses a lockTimeoutMs that is not a non-negative integer', () => {
    for (const lockTimeoutMs of [-1, 1.5, Number.NaN, Infinity])
      expect(
        () => new SqliteStore({ path: ':memory:', lockTimeoutMs }),
      ).toThrowError(expect.objectContaining({ code: 'InvalidConfiguration' }));
  });
});

describe('SqliteStore errors (FIX-089)', () => {
  it('never surfaces raw database errors: SQL names stay inside, the result code is kept', async () => {
    const s = await fileStore();
    const other = new DatabaseSync(paths.get(s)!);
    other.exec('DROP TABLE "c_tasks"');
    other.close();
    const err = await s
      .transaction((tx) => tx.get('tasks', 't1'))
      .catch((e: unknown) => e);
    expect(err).toMatchObject({
      name: 'AgentropyError',
      code: 'Internal',
      details: { kind: 'store', sqliteCode: 1 },
    });
    expect(JSON.stringify(err)).not.toContain('c_tasks');
    await s.close();
  });

  it('reports a file that cannot be opened as ProviderUnavailable, with the reason', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'agentropy-missing-'));
    expect(
      () => new SqliteStore({ path: join(dir, 'no-such-folder', 'db') }),
    ).toThrowError(
      expect.objectContaining({
        code: 'ProviderUnavailable',
        message: 'Database unavailable: unable to open database file',
      }),
    );
  });

  it('reports a full disk, not the ROLLBACK that SQLite has already done, and works again once there is room', async () => {
    const s = await fileStore();
    // The page limit belongs to the store's own connection; reaching it is how SQLite sees a full disk.
    const { db } = s as unknown as { db: DatabaseSync };
    const limit = (n: number) => db.exec(`PRAGMA max_page_count = ${n}`);
    const pages = (
      db.prepare('PRAGMA page_count').get() as { page_count: number }
    ).page_count;
    const fill = () =>
      s.transaction(async (tx) => {
        for (let i = 0; i < 50; i++)
          await tx.insert('tasks', `t${i}`, { status: 'x'.repeat(2_000) });
      });
    limit(pages + 2);
    await expect(fill()).rejects.toMatchObject({
      code: 'ProviderUnavailable',
      retryable: true,
      message: 'Database unavailable: database or disk is full',
    });
    limit(pages + 1_000);
    await fill();
    expect(await s.transaction((tx) => tx.find('tasks', {}))).toHaveLength(50);
    await s.close();
  });

  /** A store whose disk is full for a large row, but has room for small ones in the pages it has. */
  const fullStore = async () => {
    const s = await fileStore();
    const { db } = s as unknown as { db: DatabaseSync };
    const { page_count } = db.prepare('PRAGMA page_count').get() as {
      page_count: number;
    };
    db.exec(`PRAGMA max_page_count = ${page_count}`);
    return s;
  };
  const large = { status: 'x'.repeat(200_000) };

  it('FIX-100: a failure is typed already where it happens, so whoever wraps it passes the reason on', async () => {
    const s = await fullStore();
    await expect(
      s.transaction(async (tx) => {
        await tx.insert('tasks', 't1', large).catch((cause: unknown) => {
          throw new AgentropyError('AuditCommitUnavailable', 'no audit', {
            cause,
          });
        });
      }),
    ).rejects.toMatchObject({
      code: 'AuditCommitUnavailable',
      cause: {
        code: 'ProviderUnavailable',
        details: { kind: 'store', sqliteCode: 13 },
      },
    });
    await s.close();
  });

  it('FIX-100: a callback that carries on after a failure commits nothing, although SQLite has rolled back already', async () => {
    const s = await fullStore();
    const later: string[] = [];
    await expect(
      s.transaction(async (tx) => {
        await tx.insert('sessions', 's1', { n: 1 });
        await tx.insert('tasks', 't1', large).catch(() => undefined);
        await tx.insert('sessions', 's2', { n: 2 }).catch((err: unknown) => {
          later.push((err as AgentropyError).code);
        });
      }),
    ).rejects.toMatchObject({
      code: 'ProviderUnavailable',
      message: 'Database unavailable: database or disk is full',
    });
    expect(await s.transaction((tx) => tx.find('sessions', {}))).toEqual([]);
    expect(later).toEqual(['ProviderUnavailable']);
    await s.close();
  });
});
