/** @agentropy/store-sqlite — Store port adapter on the built-in node:sqlite module (ADR-0017, ADR-0027). */
import {
  DatabaseSync,
  type SQLInputValue,
  type StatementSync,
} from 'node:sqlite';
import {
  AgentropyError,
  AsyncMutex,
  STORE_COLLECTIONS,
  indexValues,
  staleRevision,
  storeClosed,
  transactionEnded,
  type CollectionName,
  type FindOptions,
  type Store,
  type StoreTx,
  type StoredDocument,
} from '@agentropy/core';

export const packageName = '@agentropy/store-sqlite' as const;

const SCHEMA_VERSION = 1;
const table = (c: CollectionName) => `"c_${c}"`;
const col = (field: string) => `"i_${field}"`;

/** Another connection holds the lock (SQLite primary result code). */
const SQLITE_BUSY = 5;
/** The file or its disk cannot be used now: PERM, NOMEM, READONLY, IOERR, FULL, CANTOPEN, PROTOCOL. */
const UNAVAILABLE = new Set([3, 7, 8, 10, 13, 14, 15]);

/** SQLite's result code of an error thrown by node:sqlite (the low byte is the primary code); undefined for any other. */
function sqliteCode(err: unknown): number | undefined {
  const e = err as { code?: unknown; errcode?: unknown } | null | undefined;
  return e?.code === 'ERR_SQLITE_ERROR' && typeof e.errcode === 'number'
    ? e.errcode
    : undefined;
}

const isBusy = (err: unknown) =>
  ((sqliteCode(err) ?? 0) & 0xff) === SQLITE_BUSY;

/**
 * SQLite errors never leave the adapter raw (a message can carry SQL text), as in the PostgreSQL adapter: a lock another
 * process keeps past `lockTimeoutMs` is a retryable Timeout, a file or disk that cannot be used ProviderUnavailable
 * (retryable), anything else Internal. Only the result code and SQLite's fixed description of it are kept, and `kind`,
 * by which the runtime knows whose failure it is (FIX-103).
 */
function fromSqlite(err: unknown): unknown {
  const code = sqliteCode(err);
  if (code === undefined) return err;
  const details = { kind: 'store', sqliteCode: code };
  if (isBusy(err))
    return new AgentropyError(
      'Timeout',
      'Timed out waiting for the database lock',
      { details },
    );
  const text = (err as { errstr?: unknown }).errstr;
  const unavailable = UNAVAILABLE.has(code & 0xff);
  return new AgentropyError(
    unavailable ? 'ProviderUnavailable' : 'Internal',
    `${unavailable ? 'Database unavailable' : 'Database error'}${typeof text === 'string' ? `: ${text}` : ''}`,
    { details },
  );
}

/**
 * How long to wait before trying for the lock again. SQLite has no queue for it, so a waiter only gets the lock by
 * trying while it is free, and a process that writes without a break leaves it free for moments only: short random
 * pauses keep the waiter from starving (SQLite's own busy wait grows to 100 ms between tries).
 */
const pauseMs = (attempt: number) =>
  1 + Math.random() * Math.min(2 ** attempt, 10);

/** Runs `step` of the constructor, which cannot wait on the event loop, until the lock is free or the time is up. */
function whenUnlocked(lockTimeoutMs: number, step: () => void): void {
  const deadline = performance.now() + lockTimeoutMs;
  for (let attempt = 0; ; attempt++) {
    try {
      return step();
    } catch (err) {
      if (!isBusy(err) || performance.now() >= deadline) throw err;
    }
    Atomics.wait(
      new Int32Array(new SharedArrayBuffer(4)),
      0,
      0,
      pauseMs(attempt),
    );
  }
}

/** Ends a failed transaction and never throws, so the failure that ended it is the one reported. */
function rollback(db: DatabaseSync): void {
  try {
    // SQLite has rolled back by itself after some failures (a full disk, an I/O error).
    if (db.isTransaction) db.exec('ROLLBACK');
  } catch {
    // The connection reports its own state on the next statement.
  }
}

/** Creates or evolves the schema in one transaction, so processes that start together on one file take turns. */
function migrate(db: DatabaseSync, lockTimeoutMs: number): void {
  whenUnlocked(lockTimeoutMs, () => db.exec('BEGIN IMMEDIATE'));
  try {
    db.exec(
      'CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY)',
    );
    db.exec(
      'CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value INTEGER NOT NULL)',
    );
    db.exec("INSERT OR IGNORE INTO meta (key, value) VALUES ('seq', 0)");
    const applied = db
      .prepare('SELECT MAX(version) AS v FROM schema_migrations')
      .get() as { v: number | null };
    if ((applied.v ?? 0) > SCHEMA_VERSION) {
      throw new AgentropyError(
        'IncompatibleVersion',
        `Database schema ${applied.v} is newer than this adapter (${SCHEMA_VERSION})`,
        { details: { kind: 'store-schema' } },
      );
    }
    for (const [c, fields] of Object.entries(STORE_COLLECTIONS) as [
      CollectionName,
      readonly string[],
    ][]) {
      const indexCols = fields.map((f) => `${col(f)}`).join(', ');
      db.exec(
        `CREATE TABLE IF NOT EXISTS ${table(c)} (id TEXT PRIMARY KEY, revision INTEGER NOT NULL, seq INTEGER NOT NULL, value TEXT NOT NULL${indexCols ? `, ${indexCols}` : ''})`,
      );
      evolve(db, c, fields);
      db.exec(`CREATE INDEX IF NOT EXISTS "x_${c}_seq" ON ${table(c)} (seq)`);
      for (const f of fields)
        db.exec(
          `CREATE INDEX IF NOT EXISTS "x_${c}_${f}" ON ${table(c)} (${col(f)}, seq)`,
        );
    }
    db.exec(
      `INSERT OR IGNORE INTO schema_migrations (version) VALUES (${SCHEMA_VERSION})`,
    );
    whenUnlocked(lockTimeoutMs, () => db.exec('COMMIT'));
  } catch (err) {
    rollback(db);
    throw err;
  }
}

/**
 * Additive schema evolution (FEAT-028.3): an index field added to an existing collection gets its column, and the
 * column is backfilled from the stored JSON, so a database written by an older release keeps answering queries.
 */
function evolve(
  db: DatabaseSync,
  c: CollectionName,
  fields: readonly string[],
): void {
  const have = new Set(
    (
      db.prepare(`PRAGMA table_info(${table(c)})`).all() as { name: string }[]
    ).map((r) => r.name),
  );
  const missing = fields.filter((f) => !have.has(`i_${f}`));
  if (!missing.length) return;
  for (const f of missing)
    db.exec(`ALTER TABLE ${table(c)} ADD COLUMN ${col(f)}`);
  const update = db.prepare(
    `UPDATE ${table(c)} SET ${missing.map((f) => `${col(f)} = ?`).join(', ')} WHERE id = ?`,
  );
  for (const r of db
    .prepare(`SELECT id, value FROM ${table(c)}`)
    .all() as unknown as { id: string; value: string }[]) {
    const idx = indexValues(c, JSON.parse(r.value));
    update.run(...missing.map((f) => idx[f] as SQLInputValue), r.id);
  }
}

interface Row {
  id: string;
  revision: number;
  seq: number;
  value: string;
}

const toDoc = <T>(r: Row): StoredDocument<T> => ({
  id: r.id,
  revision: r.revision,
  seq: r.seq,
  value: JSON.parse(r.value) as T,
});

export interface SqliteStoreOptions {
  /** File path, or ":memory:" (then durability is "none"). */
  path: string;
  /**
   * How long a transaction waits while another process holds the file's write lock, in ms (default 30,000; 0 tries
   * once). The wait leaves the event loop free. A transaction still waiting then fails with the retryable `Timeout`,
   * as with `lockTimeoutMs` of the PostgreSQL adapter. Opening the store waits as long, but blocks: it is synchronous.
   */
  lockTimeoutMs?: number;
}

/**
 * SQLite store in WAL mode with synchronous=FULL, for one host. One `transaction` = one `BEGIN IMMEDIATE … COMMIT`;
 * transactions are serialized by an in-process mutex and, between processes sharing the file, by SQLite's write
 * lock. Not HA (ADR-0017).
 */
export class SqliteStore implements Store {
  readonly durability: Store['durability'];
  private readonly db: DatabaseSync;
  private readonly mutex = new AsyncMutex();
  private readonly lockTimeoutMs: number;
  /** When this process last held the write lock (monotonic ms). */
  private lastHeld = 0;
  private closed = false;

  constructor(options: SqliteStoreOptions) {
    this.lockTimeoutMs = options.lockTimeoutMs ?? 30_000;
    if (!Number.isSafeInteger(this.lockTimeoutMs) || this.lockTimeoutMs < 0)
      throw new AgentropyError(
        'InvalidConfiguration',
        'lockTimeoutMs must be a non-negative integer',
      );
    this.durability =
      options.path === ':memory:' ? 'none' : 'durable-execution';
    let db: DatabaseSync | undefined;
    try {
      // No busy_timeout: SQLite would sleep inside the call and stop this process's timers, lease heartbeat and
      // requests for as long. `whenUnlocked` and `withLock` wait instead.
      const opened = (db = new DatabaseSync(options.path));
      whenUnlocked(this.lockTimeoutMs, () => {
        // Switching a new file to WAL, or being the first to open a file that is in WAL mode, needs the file alone.
        opened.exec('PRAGMA journal_mode = WAL');
        opened.exec('PRAGMA synchronous = FULL');
        // The WAL file shrinks back after a burst of writes instead of staying at its high-water mark.
        opened.exec('PRAGMA journal_size_limit = 67108864');
      });
      migrate(db, this.lockTimeoutMs);
    } catch (err) {
      db?.close();
      throw fromSqlite(err);
    }
    this.db = db;
  }

  transaction<T>(fn: (tx: StoreTx) => Promise<T>): Promise<T> {
    const queuedAt = performance.now();
    return this.mutex.run(async () => {
      if (this.closed) throw storeClosed();
      this.failure = undefined;
      const state = { ended: false };
      try {
        await this.withLock('BEGIN IMMEDIATE', queuedAt);
        const result = await fn(this.tx(state));
        state.ended = true;
        if (this.failure) throw this.failure; // the callback carried on after it
        await this.withLock('COMMIT', performance.now());
        return result;
      } catch (err) {
        state.ended = true;
        rollback(this.db);
        throw fromSqlite(err);
      }
    });
  }

  /**
   * Runs BEGIN or COMMIT, trying again while another process holds the lock (a COMMIT only waits where the file could
   * not be switched to WAL). The time counts from `askedAt`, or from when this process last had the lock if that was
   * later: while the lock stays taken, transactions queued behind each other run out of time together instead of
   * one full wait after the other.
   */
  private async withLock(
    sql: 'BEGIN IMMEDIATE' | 'COMMIT',
    askedAt: number,
  ): Promise<void> {
    for (let attempt = 0; ; attempt++) {
      try {
        this.db.exec(sql);
        this.lastHeld = performance.now();
        return;
      } catch (err) {
        const since = Math.max(askedAt, this.lastHeld);
        if (!isBusy(err) || performance.now() - since >= this.lockTimeoutMs)
          throw err;
      }
      await new Promise((r) => setTimeout(r, pauseMs(attempt)));
    }
  }

  async close(): Promise<void> {
    await this.mutex.run(async () => {
      if (!this.closed) {
        this.closed = true;
        this.statements.clear();
        this.db.close();
      }
    });
  }

  /** Prepared statements by SQL text: the SQL varies only by collection and filter shape, so the set stays small. */
  private readonly statements = new Map<string, StatementSync>();
  private prep(sql: string): StatementSync {
    let st = this.statements.get(sql);
    if (!st) {
      if (this.statements.size >= 512) this.statements.clear();
      this.statements.set(sql, (st = this.db.prepare(sql)));
    }
    return st;
  }

  /** What the first statement that failed in the open transaction failed with. */
  private failure: unknown;

  /**
   * Runs one statement of the callback. Its error is one of the contract from the start, because the callback may wrap
   * it (FIX-100). The first one ends the transaction: after a full disk or an I/O error SQLite has rolled back by itself,
   * and would commit every later statement on its own.
   */
  private run<T>(sql: string, use: (st: StatementSync) => T): T {
    if (this.failure) throw this.failure;
    try {
      return use(this.prep(sql));
    } catch (err) {
      const error = fromSqlite(err);
      if (error !== err) this.failure = error;
      throw error;
    }
  }

  private nextSeq(): number {
    return this.run(
      "UPDATE meta SET value = value + 1 WHERE key = 'seq' RETURNING value",
      (st) => (st.get() as { value: number }).value,
    );
  }

  private tx(state: { ended: boolean }): StoreTx {
    const run = <T>(sql: string, use: (st: StatementSync) => T): T => {
      if (state.ended) throw transactionEnded();
      return this.run(sql, use);
    };
    const get = <T>(c: CollectionName, id: string) => {
      const r = run(
        `SELECT id, revision, seq, value FROM ${table(c)} WHERE id = ?`,
        (st) => st.get(id) as Row | undefined,
      );
      return r ? toDoc<T>(r) : undefined;
    };
    const write = (
      c: CollectionName,
      id: string,
      revision: number,
      seq: number,
      value: unknown,
      insert: boolean,
    ) => {
      const idx = indexValues(c, value);
      const fields = Object.keys(idx);
      const json = JSON.stringify(value);
      if (insert) {
        const cols = [
          'id',
          'revision',
          'seq',
          'value',
          ...fields.map(col),
        ].join(', ');
        run(
          `INSERT INTO ${table(c)} (${cols}) VALUES (${['?', '?', '?', '?', ...fields.map(() => '?')].join(', ')})`,
          (st) =>
            st.run(
              id,
              revision,
              seq,
              json,
              ...(Object.values(idx) as SQLInputValue[]),
            ),
        );
      } else {
        const sets = [
          'revision = ?',
          'value = ?',
          ...fields.map((f) => `${col(f)} = ?`),
        ].join(', ');
        run(`UPDATE ${table(c)} SET ${sets} WHERE id = ?`, (st) =>
          st.run(
            revision,
            json,
            ...(Object.values(idx) as SQLInputValue[]),
            id,
          ),
        );
      }
    };
    return {
      get: async (c, id) => get(c, id),
      insert: async <T>(c: CollectionName, id: string, value: T) => {
        if (get(c, id)) throw staleRevision(c, id, 'exists');
        indexValues(c, value);
        const seq = this.nextSeq();
        write(c, id, 1, seq, value, true);
        return { id, revision: 1, seq, value: structuredClone(value) };
      },
      update: async <T>(
        c: CollectionName,
        id: string,
        expected: number,
        value: T,
      ) => {
        const cur = get(c, id);
        if (!cur) throw staleRevision(c, id, 'missing', expected);
        if (cur.revision !== expected)
          throw staleRevision(c, id, 'revision', expected, cur.revision);
        write(c, id, expected + 1, cur.seq, value, false);
        return {
          id,
          revision: expected + 1,
          seq: cur.seq,
          value: structuredClone(value),
        };
      },
      remove: async (c, id, expected) => {
        const cur = get(c, id);
        if (!cur) throw staleRevision(c, id, 'missing', expected);
        if (cur.revision !== expected)
          throw staleRevision(c, id, 'revision', expected, cur.revision);
        run(`DELETE FROM ${table(c)} WHERE id = ?`, (st) => st.run(id));
      },
      find: async <T, C extends CollectionName>(
        c: C,
        o: FindOptions<C> = {},
      ) => {
        const allowed = new Set<string>(STORE_COLLECTIONS[c]);
        const clauses: string[] = [];
        const params: SQLInputValue[] = [];
        for (const [field, v] of Object.entries(o.where ?? {}) as [
          string,
          string | number | null,
        ][]) {
          if (!allowed.has(field))
            throw new AgentropyError(
              'Internal',
              `${c}.${field} is not indexed`,
            );
          if (v === null) clauses.push(`${col(field)} IS NULL`);
          else {
            clauses.push(`${col(field)} = ?`);
            params.push(v);
          }
        }
        if (o.range) {
          const f = String(o.range.field);
          if (!allowed.has(f))
            throw new AgentropyError('Internal', `${c}.${f} is not indexed`);
          clauses.push(`${col(f)} IS NOT NULL`);
          if (o.range.gte !== undefined && o.range.gte !== null) {
            clauses.push(`${col(f)} >= ?`);
            params.push(o.range.gte);
          }
          if (o.range.lte !== undefined && o.range.lte !== null) {
            clauses.push(`${col(f)} <= ?`);
            params.push(o.range.lte);
          }
        }
        if (o.afterSeq !== undefined) {
          clauses.push('seq > ?');
          params.push(o.afterSeq);
        }
        if (o.beforeSeq !== undefined) {
          clauses.push('seq < ?');
          params.push(o.beforeSeq);
        }
        const by = o.orderBy ?? 'seq';
        if (by !== 'seq' && !allowed.has(String(by)))
          throw new AgentropyError(
            'Internal',
            `${c}.${String(by)} is not indexed`,
          );
        const dir = o.descending ? ' DESC' : '';
        const order =
          by === 'seq' ? `seq${dir}` : `${col(String(by))}${dir}, seq${dir}`;
        const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
        const limit =
          o.limit !== undefined
            ? `LIMIT ${Math.max(0, Math.floor(o.limit))}`
            : '';
        const rows = run(
          `SELECT id, revision, seq, value FROM ${table(c)} ${where} ORDER BY ${order} ${limit}`,
          (st) => st.all(...params) as unknown as Row[],
        );
        return rows.map((r) => toDoc<T>(r));
      },
    };
  }
}
