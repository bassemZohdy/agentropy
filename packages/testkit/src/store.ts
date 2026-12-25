/** Reusable Store conformance suite (ADR-0017): every adapter (memory, SQLite, later PostgreSQL) must pass it. */
import {
  AgentropyError,
  isAgentropyError,
  type Store,
  type StoreTx,
} from '@agentropy/core';
import type { TestApi } from './communication.js';

async function code(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return 'no-error';
  } catch (err) {
    return isAgentropyError(err) ? err.code : 'non-agentropy';
  }
}

export interface StoreConformanceOptions {
  create: () => Promise<Store>;
  /** For durable adapters: close and reopen the same underlying storage. */
  reopen?: (store: Store) => Promise<Store>;
}

export function defineStoreConformance(
  t: TestApi,
  name: string,
  o: StoreConformanceOptions,
): void {
  t.describe(`store conformance: ${name}`, () => {
    t.it('insert/get and duplicate IDs fail StaleRevision', async () => {
      const s = await o.create();
      const doc = await s.transaction((tx) =>
        tx.insert('tasks', 't1', { tenantId: 'a', status: 'created' }),
      );
      t.expect([doc.revision, doc.value]).toEqual([
        1,
        { tenantId: 'a', status: 'created' },
      ]);
      t.expect(
        await code(
          s.transaction((tx) => tx.insert('tasks', 't1', { tenantId: 'a' })),
        ),
      ).toBe('StaleRevision');
      t.expect(
        (await s.transaction((tx) => tx.get('tasks', 't1')))?.value,
      ).toEqual({ tenantId: 'a', status: 'created' });
      t.expect(await s.transaction((tx) => tx.get('tasks', 'nope'))).toBe(
        undefined,
      );
      await s.close();
    });

    t.it(
      'update and remove are compare-and-swap on revision; seq is stable',
      async () => {
        const s = await o.create();
        const a = await s.transaction((tx) =>
          tx.insert('tasks', 't1', { status: 'created' }),
        );
        const b = await s.transaction((tx) =>
          tx.update('tasks', 't1', 1, { status: 'assigned' }),
        );
        t.expect([b.revision, b.seq]).toEqual([2, a.seq]);
        t.expect(
          await code(
            s.transaction((tx) =>
              tx.update('tasks', 't1', 1, { status: 'running' }),
            ),
          ),
        ).toBe('StaleRevision');
        t.expect(
          await code(
            s.transaction((tx) => tx.update('tasks', 'missing', 1, {})),
          ),
        ).toBe('StaleRevision');
        t.expect(
          await code(s.transaction((tx) => tx.remove('tasks', 't1', 1))),
        ).toBe('StaleRevision');
        await s.transaction((tx) => tx.remove('tasks', 't1', 2));
        t.expect(await s.transaction((tx) => tx.get('tasks', 't1'))).toBe(
          undefined,
        );
        await s.close();
      },
    );

    t.it(
      'find filters by indexed equality and range, orders by seq or field, pages by seq',
      async () => {
        const s = await o.create();
        await s.transaction(async (tx) => {
          await tx.insert('wakeups', 'w3', {
            taskId: 'x',
            status: 'armed',
            dueAt: '2026-11-05T03:00:00Z',
          });
          await tx.insert('wakeups', 'w1', {
            taskId: 'x',
            status: 'armed',
            dueAt: '2026-11-05T01:00:00Z',
          });
          await tx.insert('wakeups', 'w2', {
            taskId: 'y',
            status: 'fired',
            dueAt: '2026-11-05T02:00:00Z',
          });
          await tx.insert('wakeups', 'w4', { taskId: 'y', status: 'armed' });
        });
        const ids = async (p: Promise<{ id: string }[]>) =>
          (await p).map((d) => d.id);
        t.expect(
          await ids(
            s.transaction((tx) =>
              tx.find('wakeups', { where: { status: 'armed' } }),
            ),
          ),
        ).toEqual(['w3', 'w1', 'w4']);
        t.expect(
          await ids(
            s.transaction((tx) =>
              tx.find('wakeups', {
                where: { status: 'armed' },
                range: { field: 'dueAt', lte: '2026-11-05T02:30:00Z' },
              }),
            ),
          ),
        ).toEqual(['w1']);
        t.expect(
          await ids(
            s.transaction((tx) =>
              tx.find('wakeups', {
                where: { status: 'armed' },
                orderBy: 'dueAt',
                limit: 2,
              }),
            ),
          ),
        ).toEqual(['w4', 'w1']);
        const first = (await s.transaction((tx) => tx.find('wakeups', {})))[0]!;
        t.expect(
          await ids(
            s.transaction((tx) =>
              tx.find('wakeups', { afterSeq: first.seq, limit: 1 }),
            ),
          ),
        ).toEqual(['w1']);
        t.expect(
          await ids(
            s.transaction((tx) =>
              tx.find('wakeups', { where: { dueAt: null } }),
            ),
          ),
        ).toEqual(['w4']);
        await s.close();
      },
    );

    t.it(
      'limit 0 returns nothing; strings order by code unit, nulls first; ranges combine with equality',
      async () => {
        const s = await o.create();
        await s.transaction(async (tx) => {
          for (const [id, dueAt] of [
            ['w-e', 'é'],
            ['w-z', 'Z'],
            ['w-a', 'a'],
            ['w-b', 'b'],
          ] as const)
            await tx.insert('wakeups', id, {
              taskId: 'x',
              status: 'armed',
              dueAt,
            });
          await tx.insert('wakeups', 'w-fired', {
            taskId: 'x',
            status: 'fired',
            dueAt: 'a',
          });
          await tx.insert('wakeups', 'w-null', {
            taskId: 'x',
            status: 'armed',
          });
        });
        const ids = async (p: Promise<{ id: string }[]>) =>
          (await p).map((d) => d.id);
        t.expect(
          await ids(s.transaction((tx) => tx.find('wakeups', { limit: 0 }))),
        ).toEqual([]);
        // Code-unit order (uppercase before lowercase, accented after ASCII), nulls first.
        t.expect(
          await ids(
            s.transaction((tx) =>
              tx.find('wakeups', {
                where: { status: 'armed' },
                orderBy: 'dueAt',
              }),
            ),
          ),
        ).toEqual(['w-null', 'w-z', 'w-a', 'w-b', 'w-e']);
        // Descending is the exact reverse, with and without a limit.
        t.expect(
          await ids(
            s.transaction((tx) =>
              tx.find('wakeups', {
                where: { status: 'armed' },
                orderBy: 'dueAt',
                descending: true,
              }),
            ),
          ),
        ).toEqual(['w-e', 'w-b', 'w-a', 'w-z', 'w-null']);
        t.expect(
          await ids(
            s.transaction((tx) =>
              tx.find('wakeups', { descending: true, limit: 2 }),
            ),
          ),
        ).toEqual(['w-null', 'w-fired']);
        // `beforeSeq` continues a descending page: the rows committed before the last one seen (FIX-062).
        const newest = (
          await s.transaction((tx) =>
            tx.find('wakeups', { descending: true, limit: 2 }),
          )
        ).at(-1)!;
        t.expect(
          await ids(
            s.transaction((tx) =>
              tx.find('wakeups', {
                descending: true,
                beforeSeq: newest.seq,
                limit: 2,
              }),
            ),
          ),
        ).toEqual(['w-b', 'w-a']);
        t.expect(
          await ids(
            s.transaction((tx) =>
              tx.find('wakeups', {
                where: { status: 'armed' },
                range: { field: 'dueAt', gte: 'a', lte: 'b' },
                orderBy: 'dueAt',
              }),
            ),
          ),
        ).toEqual(['w-a', 'w-b']);
        await s.close();
      },
    );

    t.it(
      'a failed transaction rolls back every write across collections',
      async () => {
        const s = await o.create();
        await s.transaction((tx) =>
          tx.insert('tasks', 't1', { status: 'running' }),
        );
        const result = await code(
          s.transaction(async (tx) => {
            await tx.update('tasks', 't1', 1, { status: 'waiting' });
            await tx.insert('checkpoints', 'c1', { taskId: 't1', data: 1 });
            await tx.insert('wakeups', 'w1', { taskId: 't1', status: 'armed' });
            await tx.insert('tasks', 't1', {}); // duplicate → StaleRevision → rollback
          }),
        );
        t.expect(result).toBe('StaleRevision');
        const after = await s.transaction(async (tx) => [
          await tx.get('tasks', 't1'),
          await tx.get('checkpoints', 'c1'),
          await tx.get('wakeups', 'w1'),
        ]);
        t.expect([
          after[0]?.revision,
          after[0]?.value,
          after[1],
          after[2],
        ]).toEqual([1, { status: 'running' }, undefined, undefined]);
        await s.close();
      },
    );

    t.it(
      'transactions are serialized: concurrent read-modify-write loses no update',
      async () => {
        const s = await o.create();
        await s.transaction((tx) => tx.insert('sessions', 'counter', { n: 0 }));
        await Promise.all(
          Array.from({ length: 20 }, () =>
            s.transaction(async (tx) => {
              const cur = (await tx.get<{ n: number }>('sessions', 'counter'))!;
              await new Promise((r) => setTimeout(r, 1));
              await tx.update('sessions', 'counter', cur.revision, {
                n: cur.value.n + 1,
              });
            }),
          ),
        );
        t.expect(
          (
            await s.transaction((tx) =>
              tx.get<{ n: number }>('sessions', 'counter'),
            )
          )?.value.n,
        ).toBe(20);
        await s.close();
      },
    );

    t.it(
      'a transaction that conflicts is run again whatever its callback makes of the conflict',
      async () => {
        const s = await o.create();
        await s.transaction((tx) => tx.insert('sessions', 'counter', { n: 0 }));
        const add = (i: number, hide: (cause: unknown) => void) =>
          s.transaction(async (tx) => {
            try {
              const cur = (await tx.get<{ n: number }>('sessions', 'counter'))!;
              await tx.update('sessions', 'counter', cur.revision, {
                n: cur.value.n + 1,
              });
              await tx.find('sessions', {}); // a buffered update is sent, and loses, at the latest here
            } catch (cause) {
              hide(cause);
            }
            await tx.insert('effects', `e${i}`, { taskId: 't' });
          });
        await Promise.all(
          Array.from({ length: 8 }, (_, i) =>
            add(i, (cause) => {
              // Every second one reports it in its own words, as an audit write does; the others carry on as if it
              // had not happened.
              if (i % 2)
                throw new AgentropyError('AuditCommitUnavailable', 'no audit', {
                  cause,
                });
            }),
          ),
        );
        t.expect(
          await s.transaction(async (tx) => [
            (await tx.get<{ n: number }>('sessions', 'counter'))?.value.n,
            (await tx.find('effects', {})).length,
          ]),
        ).toEqual([8, 8]);
        await s.close();
      },
    );

    t.it(
      'operations that a callback starts together take effect in that order, and none is lost',
      async () => {
        const s = await o.create();
        const values = async (docs: ReturnType<StoreTx['find']>) =>
          (await docs).map((d) => [d.id, (d.value as { n: number }).n]);
        await s.transaction(async (tx) => {
          await tx.insert('effects', 'a', { taskId: 't', n: 1 });
          const [before] = await Promise.all([
            values(tx.find('effects', {})),
            tx.update('effects', 'a', 1, { taskId: 't', n: 2 }),
            tx.insert('effects', 'b', { taskId: 't', n: 1 }),
          ]);
          const after = await Promise.all([
            values(tx.find('effects', { where: { taskId: 't' } })),
            values(tx.find('effects', {})),
          ]);
          const value = { taskId: 't', n: 0 };
          await Promise.all(
            ['c', 'd'].map((id, i) => {
              value.n = i; // what is written is the value at the time of the call
              return tx.insert('effects', id, value);
            }),
          );
          const now = [
            ['a', 2],
            ['b', 1],
          ];
          t.expect([before, after]).toEqual([[['a', 1]], [now, now]]);
        });
        t.expect(
          await s.transaction((tx) => values(tx.find('effects', {}))),
        ).toEqual([
          ['a', 2],
          ['b', 1],
          ['c', 0],
          ['d', 1],
        ]);
        await s.close();
      },
    );

    t.it(
      'an operation that comes after the end of its transaction is refused, and changes nothing',
      async () => {
        const s = await o.create();
        const value = { taskId: 't' };
        let ended!: StoreTx;
        await s.transaction(async (tx) => {
          ended = tx;
          await tx.insert('effects', 'a', value);
        });
        const late: Promise<string>[] = [];
        const failed = s.transaction(async (tx) => {
          // One branch fails, and the transaction with it, while the other still has something to do.
          const branch = async () => {
            for (let i = 0; i < 50; i++) await tx.get('effects', 'a');
            await tx.insert('effects', 'b', value);
          };
          late.push(code(branch()));
          await tx.get('effects', 'a');
          throw new AgentropyError('QuotaExceeded', 'this branch fails');
        });
        t.expect(await code(failed)).toBe('QuotaExceeded');
        late.push(
          code(ended.get('effects', 'a')),
          code(ended.find('effects', {})),
          code(ended.insert('effects', 'c', value)),
          code(ended.update('effects', 'a', 1, value)),
          code(ended.remove('effects', 'a', 1)),
        );
        t.expect(await Promise.all(late)).toEqual(
          Array.from({ length: 6 }, () => 'Internal'),
        );
        t.expect(
          (await s.transaction((tx) => tx.find('effects', {}))).map((d) => [
            d.id,
            d.revision,
          ]),
        ).toEqual([['a', 1]]);
        await s.close();
      },
    );

    t.it(
      'a transaction of 2,000 writes commits as a whole, in the order of its calls, or not at all',
      async () => {
        const s = await o.create();
        const n = 2_000; // more than one statement of a SQL adapter can take
        const ids = Array.from({ length: n }, (_, i) => `t${i}`);
        const fill = (count: number, last: string) =>
          s.transaction(async (tx) => {
            const docs = [];
            for (const id of ids.slice(0, count))
              docs.push(await tx.insert('tasks', id, { status: 'created' }));
            await tx.insert('outbox', last, { published: 0 });
            return docs;
          });
        await s.transaction((tx) =>
          tx.insert('outbox', 'taken', { published: 0 }),
        );
        t.expect(await code(fill(300, 'taken'))).toBe('StaleRevision');
        t.expect(await s.transaction((tx) => tx.find('tasks', {}))).toEqual([]);

        const docs = await fill(n, 'free');
        const stored = await s.transaction(async (tx) => {
          const rows = await tx.find<{ status: string }>('tasks', {});
          for (const d of rows)
            await tx.update('tasks', d.id, d.revision, { status: 'running' });
          return rows;
        });
        t.expect(stored.map((d) => d.id)).toEqual(ids);
        t.expect(docs.map((d) => d.seq)).toEqual(stored.map((d) => d.seq));
        const after = await s.transaction((tx) =>
          tx.find('tasks', { where: { status: 'running' } }),
        );
        t.expect(after.map((d) => [d.id, d.revision, d.seq])).toEqual(
          stored.map((d) => [d.id, 2, d.seq]),
        );
        await s.close();
      },
    );

    t.it('non-scalar indexed fields are rejected', async () => {
      const s = await o.create();
      t.expect(
        await code(
          s.transaction((tx) =>
            tx.insert('tasks', 'bad', { status: { nested: true } }),
          ),
        ),
      ).toBe('Internal');
      await s.close();
    });

    t.it('a closed store says that it is closed, not away', async () => {
      const s = await o.create();
      await s.transaction((tx) => tx.insert('sessions', 's1', {}));
      await s.close();
      const err: unknown = await s
        .transaction((tx) => tx.get('sessions', 's1'))
        .catch((e: unknown) => e);
      t.expect(
        isAgentropyError(err) ? [err.code, err.details] : 'non-agentropy',
      ).toEqual(['ProviderUnavailable', { reason: 'closed' }]);
    });

    if (o.reopen) {
      const reopen = o.reopen;
      t.it(
        'committed data survives close/reopen; uncommitted data does not; seq keeps increasing',
        async () => {
          const s = await o.create();
          const a = await s.transaction((tx) =>
            tx.insert('outbox', 'e1', { published: 0, aggregateId: 't1' }),
          );
          await code(
            s.transaction(async (tx) => {
              await tx.insert('outbox', 'e2', { published: 0 });
              throw new Error('crash before commit');
            }),
          );
          const s2 = await reopen(s);
          t.expect(
            (await s2.transaction((tx) => tx.find('outbox', {}))).map(
              (d) => d.id,
            ),
          ).toEqual(['e1']);
          const b = await s2.transaction((tx) =>
            tx.insert('outbox', 'e3', { published: 0 }),
          );
          t.expect(b.seq > a.seq).toBe(true);
          await s2.close();
        },
      );
    }
  });
}
