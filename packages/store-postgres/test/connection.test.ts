// FIX-093, FIX-094: what a transaction does when its connection drops, the server stops answering or cannot be
// reached, and when a callback hides the error of a statement. PGlite behind connections that behave like
// node-postgres': event emitters that emit `error` when they drop and then take no further query.
import { PGlite } from '@electric-sql/pglite';
import { AgentropyError, type StoreTx } from '@agentropy/core';
import { allowNetwork } from '@agentropy/testkit';
import { EventEmitter } from 'node:events';
import { createServer, type AddressInfo } from 'node:net';
import pg from 'pg';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  PostgresStore,
  type PgPool,
  type PgResult,
  type PostgresStoreOptions,
} from '../src/index.js';

type Answer = Promise<PgResult<Record<string, unknown>>>;

class Connection extends EventEmitter {
  gone = false;
  /** Set by the pool: `true` when the store asked for the connection to be thrown away. */
  destroyed?: boolean;
  constructor(
    private readonly send: (text: string, params?: unknown[]) => Answer,
  ) {
    super();
  }
  query(text: string, params?: unknown[]): Answer {
    return this.gone
      ? Promise.reject(
          new Error(
            'Client has encountered a connection error and is not queryable',
          ),
        )
      : this.send(text, params);
  }
  /** The server closes the connection, as in a restart: its transaction is gone, the client hears of it. */
  async drop(db: PGlite, err: Error = adminShutdown()): Promise<void> {
    await db.query('ROLLBACK');
    this.gone = true;
    if (!this.listenerCount('error'))
      throw new Error('nobody listens for `error`: the process ends here');
    this.emit('error', err);
  }
}

const adminShutdown = () =>
  Object.assign(
    new Error('terminating connection due to administrator command'),
    { code: '57P01', severity: 'FATAL' },
  );
const failsWith = (code: string) =>
  Object.assign(new Error(`failure near "secret_column"`), { code });

function setup(
  options: Partial<PostgresStoreOptions> = {},
  intercept?: (text: string, c: Connection) => Answer | undefined,
) {
  const db = new PGlite();
  const sent: string[] = [];
  const connections: Connection[] = [];
  let unreachable: Error | undefined;
  const pool: PgPool = {
    connect: async () => {
      if (unreachable) throw unreachable;
      const c: Connection = new Connection((text, params) => {
        sent.push(text);
        return intercept?.(text, c) ?? db.query(text, params);
      });
      connections.push(c);
      return Object.assign(c, {
        release: (destroy?: Error | boolean) =>
          void (c.destroyed = Boolean(destroy)),
      }) as unknown as Awaited<ReturnType<PgPool['connect']>>;
    },
  };
  return {
    db,
    sent,
    connections,
    last: () => connections.at(-1)!,
    reach: (err?: Error) => void (unreachable = err),
    store: new PostgresStore({ pool, ...options }),
  };
}

const failure = (p: Promise<unknown>) =>
  p.then(
    () => {
      throw new Error('expected a failure');
    },
    (e: unknown) => e as AgentropyError,
  );

const insert = (id: string) => (tx: StoreTx) =>
  tx.insert('sessions', id, { tenantId: 't' });

afterEach(() => vi.useRealTimers());

describe('operations that outlive their transaction (FIX-106)', () => {
  it('a branch left over from an attempt that lost a conflict sends nothing into the next one', async () => {
    const conflicts = [failsWith('40001')];
    const s = setup({}, (text) => {
      const conflict = /^SELECT .*c_tasks/.test(text) && conflicts.pop();
      return conflict ? Promise.reject(conflict) : undefined;
    });
    let attempts = 0;
    let goOn!: () => void;
    const secondAttempt = new Promise<void>((r) => (goOn = r));
    let left!: Promise<AgentropyError>;
    await s.store.transaction(async (tx) => {
      const branch = async () => {
        await insert('b')(tx);
        return tx.find('sessions', {}); // sends the write
      };
      if (++attempts === 1) {
        left = failure(secondAttempt.then(branch));
        await tx.get('tasks', 'x');
      }
      goOn();
      await left;
      await branch();
    });
    expect([attempts, (await left).code]).toEqual([2, 'Internal']);
    expect(
      (await s.store.transaction((tx) => tx.find('sessions', {}))).map(
        (d) => d.id,
      ),
    ).toEqual(['b']);
    await s.db.close();
  });
});

describe('a connection that drops while a transaction holds it (FIX-093)', () => {
  it('fails that transaction with ProviderUnavailable, not the process; the next one gets another connection', async () => {
    const s = setup();
    await s.store.transaction(insert('before'));
    const err = await failure(
      s.store.transaction(async (tx) => {
        await insert('lost')(tx);
        await s.last().drop(s.db); // between two statements: nothing but the listener hears of it
        await tx.get('sessions', 'before');
      }),
    );
    expect(err).toBeInstanceOf(AgentropyError);
    expect(err).toMatchObject({
      code: 'ProviderUnavailable',
      retryable: true,
      message: 'Database unavailable (57P01)',
    });
    expect(s.last().destroyed).toBe(true);
    expect(s.last().listenerCount('error')).toBe(0);
    await s.store.transaction(insert('after'));
    expect(s.last().destroyed).toBe(false);
    expect(s.last().listenerCount('error')).toBe(0);
    expect(
      (await s.store.transaction((tx) => tx.find('sessions', {}))).map(
        (d) => d.id,
      ),
    ).toEqual(['before', 'after']);
    await s.db.close();
  });

  it('a callback that needs the store no more still learns that nothing was committed', async () => {
    const s = setup();
    await s.store.migrate();
    const err = await failure(
      s.store.transaction(async () => s.last().drop(s.db)),
    );
    expect(err.code).toBe('ProviderUnavailable');
    await s.db.close();
  });

  it.each([
    ['the server ends the session', adminShutdown()],
    [
      'the socket is reset',
      Object.assign(new Error('read ECONNRESET 10.0.0.5:5432'), {
        code: 'ECONNRESET',
      }),
    ],
    [
      'the socket is closed for writing', // five capitals, but no SQLSTATE
      Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }),
    ],
    ['the driver gives no code', new Error('Connection terminated')],
  ])(
    'the statement on its way when %s fails the same way, and no ROLLBACK follows it',
    async (_, err) => {
      let fail = false;
      const s = setup({}, (text) =>
        fail && text.startsWith('SELECT id') ? Promise.reject(err) : undefined,
      );
      await s.store.migrate();
      fail = true;
      s.sent.length = 0;
      const seen = await failure(
        s.store.transaction((tx) => tx.get('sessions', 'x')),
      );
      expect(seen.code).toBe('ProviderUnavailable');
      expect(JSON.stringify(seen)).not.toContain('10.0.0.5');
      expect(s.last().destroyed).toBe(true);
      expect(s.sent).not.toContain('ROLLBACK');
      await s.db.query('ROLLBACK');
      await s.db.close();
    },
  );

  it('a statement the driver cannot send is a mistake, not an outage that would pass', async () => {
    const s = setup({}, (text) =>
      text.startsWith('SELECT id')
        ? Promise.reject(new RangeError('Invalid string length'))
        : undefined,
    );
    const err = await failure(
      s.store.transaction((tx) => tx.get('sessions', 'x')),
    );
    expect(err.code).toBe('Internal');
    expect(s.last().destroyed).toBe(true); // nobody knows what state it left the connection in
    await s.db.query('ROLLBACK');
    await s.db.close();
  });

  it('a callback that fails by itself keeps its error and its connection', async () => {
    const s = setup();
    const own = new Error('my own mistake');
    expect(
      await failure(
        s.store.transaction(async (tx) => {
          await tx.get('sessions', 'x');
          throw own;
        }),
      ),
    ).toBe(own);
    expect(s.last().destroyed).toBe(false);
    await s.db.close();
  });
});

describe('a connection that drops while the pool hands it over (FIX-118)', () => {
  /** A message of the PostgreSQL protocol: its type, its length and its body. */
  const message = (type: string, body: Buffer) => {
    const head = Buffer.alloc(5);
    head.write(type);
    head.writeInt32BE(body.length + 4, 1);
    return Buffer.concat([head, body]);
  };

  it('fails that transaction, not the process, with node-postgres and its pool', async () => {
    // A server that shuts down as soon as a client is let in: both messages arrive together.
    const server = createServer((socket) => {
      socket.on('error', () => undefined);
      socket.once('data', () =>
        socket.end(
          Buffer.concat([
            message('R', Buffer.alloc(4)), // AuthenticationOk
            message('Z', Buffer.from('I')), // ReadyForQuery
            message('E', Buffer.from('SFATAL\0C57P01\0Mshutting down\0\0')),
          ]),
        ),
      );
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const { port } = server.address() as AddressInfo;
    const block = allowNetwork([`127.0.0.1:${port}`]);
    const pool = new pg.Pool({ host: '127.0.0.1', port, user: 'u' });
    pool.on('error', () => undefined);
    const clients: EventEmitter[] = [];
    pool.on('connect', (client) => void clients.push(client));
    const unhandled: unknown[] = [];
    const onUnhandled = (err: unknown) => void unhandled.push(err);
    process.on('uncaughtException', onUnhandled);
    try {
      // Two stores on one pool: they share its connections, and leave nothing on them.
      for (const schema of ['a', 'b']) {
        const store = new PostgresStore({
          pool: pool as unknown as PgPool,
          schema,
        });
        await expect(store.transaction(insert('x'))).rejects.toMatchObject({
          code: 'ProviderUnavailable',
          details: { kind: 'store' },
        });
      }
      await new Promise((r) => setTimeout(r, 20));
      expect(unhandled).toEqual([]);
      expect(clients).toHaveLength(2);
      expect(pool.totalCount).toBe(0);
    } finally {
      process.off('uncaughtException', onUnhandled);
      await pool.end();
      block();
      server.close();
    }
  });
});

describe('a database that cannot be reached or does not answer (FIX-093)', () => {
  it('a refused connection is ProviderUnavailable with the reason in its details and the driver error as its cause', async () => {
    const s = setup();
    await s.store.transaction(insert('a'));
    const refused = Object.assign(
      new Error('connect ECONNREFUSED 10.0.0.5:5432'),
      { code: 'ECONNREFUSED' },
    );
    s.reach(refused);
    const err = await failure(s.store.transaction(insert('b')));
    expect(err).toMatchObject({
      code: 'ProviderUnavailable',
      message: 'Database unavailable (ECONNREFUSED)',
      details: { kind: 'store', code: 'ECONNREFUSED' },
    });
    expect(err.cause).toBe(refused); // for the operator's log; never serialized
    expect(JSON.stringify(err)).not.toContain('10.0.0.5');
    // A login the server refuses is no answer of the store either, and neither is the pool's own time limit.
    s.reach(Object.assign(new Error('password'), { code: '28P01' }));
    expect(await failure(s.store.transaction(insert('b')))).toMatchObject({
      code: 'ProviderUnavailable',
      details: { kind: 'store', sqlstate: '28P01' },
    });
    s.reach(new Error('timeout exceeded when trying to connect'));
    expect((await failure(s.store.transaction(insert('b')))).code).toBe(
      'ProviderUnavailable',
    );
    s.reach();
    await s.store.transaction(insert('b'));
    await s.db.close();
  });

  it.each(['0A000', '25006'])(
    'a server that is still a standby (%s) is unavailable, and its connection does not go back to the pool',
    async (code) => {
      let standby = false;
      const s = setup({}, (text) =>
        standby && text.startsWith('BEGIN')
          ? Promise.reject(failsWith(code))
          : undefined,
      );
      await s.store.transaction(insert('a'));
      standby = true;
      expect(await failure(s.store.transaction(insert('b')))).toMatchObject({
        code: 'ProviderUnavailable',
        details: { kind: 'store', sqlstate: code },
      });
      // The service may point to another server by now, which only a new connection reaches.
      expect(s.last().destroyed).toBe(true);
      standby = false;
      await s.store.transaction(insert('b'));
      await s.db.close();
    },
  );

  it('a statement that gets no answer is given up shortly after the server would have ended it', async () => {
    let silent = false;
    const s = setup({ statementTimeoutMs: 1_000 }, (text) =>
      silent && text.startsWith('SELECT id')
        ? new Promise<never>(() => undefined)
        : undefined,
    );
    await s.store.transaction(insert('a'));
    silent = true;
    vi.useFakeTimers();
    let settled = false;
    const pending = failure(
      s.store.transaction((tx) => tx.get('sessions', 'a')),
    ).finally(() => (settled = true));
    await vi.advanceTimersByTimeAsync(5_900);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(200);
    expect(await pending).toMatchObject({
      code: 'ProviderUnavailable',
      details: { kind: 'store', reason: 'no-answer' },
    });
    vi.useRealTimers();
    expect(s.last().destroyed).toBe(true);
    silent = false;
    await s.db.query('ROLLBACK');
    expect(
      (await s.store.transaction((tx) => tx.get('sessions', 'a')))?.id,
    ).toBe('a');
    await s.db.close();
  });

  it('an answer that arrived while the event loop was blocked still counts', async () => {
    let block = false;
    const s = setup({ statementTimeoutMs: 20 }, (text) => {
      if (!block || !text.startsWith('SELECT id')) return undefined;
      // The answer is there, but a handler keeps the process busy until long after the time limit.
      const answer = new Promise<void>((r) => setTimeout(r, 30));
      const until = performance.now() + 80;
      while (performance.now() < until);
      return answer.then(() => s.db.query(text, ['a']));
    });
    await s.store.transaction(insert('a'));
    block = true;
    expect(
      (await s.store.transaction((tx) => tx.get('sessions', 'a')))?.id,
    ).toBe('a');
    await s.db.close();
  });

  it('the server is asked to give up a worker that falls silent just as late', async () => {
    const s = setup({ statementTimeoutMs: 30_000, lockTimeoutMs: 10_000 });
    await s.store.transaction(insert('a'));
    expect(s.sent.find((t) => t.startsWith('BEGIN ISOLATION'))).toContain(
      'SET LOCAL idle_in_transaction_session_timeout = 35000',
    );
    await s.db.close();
  });

  it('also in the migration, whose lock every other worker would wait for', async () => {
    const s = setup({ statementTimeoutMs: 30_000 });
    await s.store.migrate();
    expect(s.sent.slice(0, 2)).toEqual([
      'BEGIN',
      'SET LOCAL idle_in_transaction_session_timeout = 35000',
    ]);
    await s.db.close();
  });

  it('the longest limits the server takes are the longest it is asked for', async () => {
    const s = setup({ statementTimeoutMs: 2 ** 31 - 1, lockTimeoutMs: 1e12 });
    await s.store.transaction(insert('a'));
    const settings = s.sent.filter((t) => /^SET LOCAL \w+_timeout/.test(t));
    expect(new Set(settings.map((t) => t.split(' = ')[1]))).toEqual(
      new Set(['2147483647']),
    );
    await s.db.close();
  });

  it('reads that are asked for at once are sent one by one, and the limit counts for each of them', async () => {
    let slow = false;
    let open = 0;
    let most = 0;
    // The connection answers everything itself: PGlite would take the faked time for a session that is idle.
    const s = setup({ statementTimeoutMs: 1_000 }, (text) => {
      if (!slow) return undefined;
      if (!text.startsWith('SELECT id')) return Promise.resolve({ rows: [] });
      most = Math.max(most, ++open);
      return new Promise((r) =>
        setTimeout(() => {
          open--;
          r({ rows: [] });
        }, 900),
      );
    });
    await s.store.migrate();
    slow = true;
    vi.useFakeTimers();
    const reads = s.store.transaction((tx) =>
      Promise.all(
        Array.from({ length: 20 }, (_, i) => tx.get('tasks', `${i}`)),
      ),
    );
    await vi.advanceTimersByTimeAsync(20_000);
    expect(await reads).toHaveLength(20);
    expect(most).toBe(1);
    vi.useRealTimers();
    await s.db.close();
  });

  it('without statementTimeoutMs neither side sets a limit for the other', async () => {
    const s = setup();
    await s.store.migrate();
    const timers = vi.spyOn(globalThis, 'setTimeout');
    await s.store.transaction((tx) => tx.get('sessions', 'x'));
    expect(timers).not.toHaveBeenCalled();
    timers.mockRestore();
    expect(s.sent.join()).not.toContain('idle_in_transaction');
    await s.db.close();
  });

  it('a lone client is waited for: there is no other connection to go on with', async () => {
    const db = new PGlite();
    let silent = false;
    const store = new PostgresStore({
      client: {
        query: (text, params) =>
          silent ? new Promise<never>(() => undefined) : db.query(text, params),
      },
      statementTimeoutMs: 1_000,
    });
    await store.migrate();
    silent = true;
    vi.useFakeTimers();
    let settled = false;
    void store
      .transaction((tx) => tx.get('sessions', 'x'))
      .finally(() => (settled = true));
    await vi.advanceTimersByTimeAsync(600_000);
    expect(settled).toBe(false);
    vi.useRealTimers();
    await db.close();
  });

  it('a lone client ends a transaction that failed before it begins the next one, which would commit both', async () => {
    const db = new PGlite();
    const sent: string[] = [];
    let givesUp = 0; // the driver's own time limit, such as `query_timeout` of node-postgres; the server hears nothing of it
    const store = new PostgresStore({
      client: {
        query: (text, params) => {
          sent.push(text);
          return givesUp > 0 && /^(SELECT id|ROLLBACK)/.test(text) && givesUp--
            ? Promise.reject(new Error('Query read timeout'))
            : db.query(text, params);
        },
      },
    });
    const fails = async () =>
      expect(
        await failure(
          store.transaction(async (tx) => {
            await insert('half')(tx);
            await tx.find('sessions', {}); // the insert is sent before it
          }),
        ),
      ).toMatchObject({ code: 'ProviderUnavailable' });
    const ids = async () =>
      (await store.transaction((tx) => tx.find('sessions', {}))).map(
        (d) => d.id,
      );
    await store.transaction(insert('before'));

    givesUp = 1;
    await fails();
    expect(sent.at(-1)).toBe('ROLLBACK'); // at once: its locks stop others
    await store.transaction(insert('next'));
    expect(await ids()).toEqual(['before', 'next']);

    givesUp = 3; // and this time ROLLBACK gets no answer either, twice
    await fails();
    sent.length = 0;
    expect(await failure(store.transaction(insert('early')))).toMatchObject({
      code: 'ProviderUnavailable',
    });
    expect(sent).toEqual(['ROLLBACK']);
    await store.transaction(insert('last'));
    expect(await ids()).toEqual(['before', 'next', 'last']);
    await db.close();
  });

  it('a closed store says so, which no waiting mends', async () => {
    const s = setup();
    await s.store.transaction(insert('a'));
    await s.store.close();
    expect(await failure(s.store.transaction(insert('b')))).toMatchObject({
      code: 'ProviderUnavailable',
      details: { reason: 'closed' },
    });
    await s.db.close();
  });
});

describe('a statement that failed decides the transaction, whatever the callback makes of it', () => {
  /** Fails the first `times` reads of the audit head with `code`, as a server does: the transaction is over. */
  function failingReads(code: string, times: number) {
    let left = times;
    const s = setup({}, (text) => {
      if (!/^SELECT id.*c_auditHeads/.test(text) || left-- <= 0)
        return undefined;
      return s.db.query('ROLLBACK').then(() => {
        throw failsWith(code);
      });
    });
    return s;
  }
  const wrapping = async (tx: StoreTx) => {
    await insert('w')(tx);
    try {
      await tx.get('auditHeads', 't');
    } catch (cause) {
      throw new AgentropyError('AuditCommitUnavailable', 'no audit', { cause });
    }
  };

  it('FIX-094: a conflict that a callback wraps in its own error is still retried', async () => {
    const s = failingReads('40001', 2);
    await s.store.migrate();
    let runs = 0;
    await s.store.transaction(async (tx) => {
      runs++;
      await wrapping(tx);
    });
    expect(runs).toBe(3);
    expect(
      (await s.store.transaction((tx) => tx.find('sessions', {}))).length,
    ).toBe(1);
    await s.db.close();
  });

  it('any other failure stays the error the callback made of it, with a typed cause', async () => {
    const s = failingReads('53100', 1);
    await s.store.migrate();
    const err = await failure(s.store.transaction(wrapping));
    expect(err.code).toBe('AuditCommitUnavailable');
    expect(err.cause).toMatchObject({
      code: 'ProviderUnavailable',
      details: { kind: 'store', sqlstate: '53100' },
    });
    expect(String((err.cause as Error).message)).not.toContain('secret');
    await s.db.close();
  });

  it('a callback that swallows the failure does not turn it into a commit', async () => {
    const s = failingReads('57014', 1);
    await s.store.migrate();
    const err = await failure(
      s.store.transaction(async (tx) => {
        await insert('gone')(tx);
        await tx.get('auditHeads', 't').catch(() => undefined);
        return 'done';
      }),
    );
    expect(err).toMatchObject({
      code: 'Timeout',
      details: { kind: 'store' },
    });
    expect(
      await s.store.transaction((tx) => tx.find('sessions', {})),
    ).toHaveLength(0);
    await s.db.close();
  });
});

it('a transaction that is run again sends nothing outside BEGIN and COMMIT, so a pooler may give the next one another connection (FIX-096)', async () => {
  let conflicts = 0;
  const s = setup({}, (text) =>
    text === 'COMMIT' && conflicts-- > 0
      ? s.db.query('ROLLBACK').then(() => {
          throw failsWith('40001');
        })
      : undefined,
  );
  await s.store.migrate();
  conflicts = 4;
  s.sent.length = 0;
  await s.store.transaction(insert('a'));
  let inside = false;
  const outside = s.sent.filter((text) => {
    const ends = text === 'COMMIT' || text === 'ROLLBACK';
    inside = !ends && (inside || text.startsWith('BEGIN'));
    return !inside && !ends;
  });
  expect(outside).toEqual([]);
  // From the third try on it queues, as the first thing it does.
  expect(s.sent.filter((text) => text.startsWith('LOCK TABLE'))).toHaveLength(
    3,
  );
  await s.db.close();
});
