/**
 * Driver-neutral Store port (ADR-0017): named collections of JSON documents with revision CAS, a small set of
 * indexed fields per collection, and an async unit of work. Adapters must make one `transaction` atomic and
 * serialize transactions that touch the same store. No SQL-specific semantics leak through this interface.
 *
 * An adapter may re-run a transaction callback after a serialization conflict (ADR-0028), so callbacks must only
 * read and write through `tx` and have no other effects.
 */
import { AgentropyError } from './errors.js';

export const STORE_COLLECTIONS = {
  /** `callerId`, `ownerId` and `createdAt` let listings and quotas read what concerns them (FEAT-039.3). */
  tasks: [
    'tenantId',
    'status',
    'instanceId',
    'parentTaskId',
    'callerId',
    'ownerId',
    'createdAt',
    /** Null until compaction has removed the standing state of an ended task (TASK-066). */
    'compactedAt',
  ],
  /** `runAt` and `tenantId` let a worker read what is due, and a tenant's running count, without scanning (FEAT-039.3). */
  executions: ['taskId', 'state', 'runAt', 'tenantId'],
  checkpoints: ['taskId'],
  wakeups: ['taskId', 'status', 'dueAt', 'checkAt'],
  subscriptions: ['taskId', 'source', 'status'],
  mailbox: ['taskId', 'subscriptionId', 'consumed'],
  /** `at` lets compaction read only the dedupe records that fell out of the window (TASK-066). */
  inboundEvents: ['source', 'at'],
  effects: ['taskId'],
  outbox: ['published', 'aggregateId'],
  /** `pending` (1 while an entry is unacknowledged and unpresented at its revision) lets the briefing read only those (FEAT-039.3). */
  inbox: ['tenantId', 'ownerId', 'status', 'pending'],
  /** `dueAt` and `claimExpiresAt` let the expiry sweep read only what lapsed (FEAT-039.3). */
  humanActions: ['taskId', 'status', 'dueAt', 'claimExpiresAt'],
  /** `taskId` lets compaction find a task's record (instance records have none) (FEAT-040.1). */
  idempotency: ['tenantId', 'taskId'],
  /** `forwarded` (0/1) lets the forwarder read only rows still to send instead of the whole log (FEAT-039.1). */
  audit: ['tenantId', 'type', 'forwarded'],
  gates: ['taskId', 'nextCheckAt'],
  instances: ['tenantId', 'ownerId'],
  sessions: ['tenantId'],
  leases: ['kind'],
  usage: ['taskId'],
  /** `taskId` finds one projection without scanning them all (FEAT-039.2). */
  remoteTasks: [
    'tenantId',
    'status',
    'parentTaskId',
    'taskId',
    /** Lets compaction read only the terminal projections that fell out of the window (TASK-066). */
    'observedAt',
  ],
  auditPolicies: ['tenantId'],
  auditHolds: ['tenantId', 'status'],
  auditReceipts: ['tenantId'],
  /** Per-tenant audit chain head (`id` = tenant ID): the last link's hash, so appends need no chain scan. */
  auditHeads: ['tenantId'],
  /** Policy decision cache invalidations shared by every worker on the store (FEAT-033.1); pruned after 10 min. */
  policyInvalidations: ['tenantId'],
  /** A2A push notification configs (FEAT-034.3); webhook secrets are stored only sealed. */
  pushConfigs: ['tenantId', 'taskId'],
  /** A2A message history (FEAT-044.2): user messages kept per sending principal when the endpoint enables it. */
  a2aHistory: ['tenantId', 'taskId'],
  /** Agent memory (FEAT-045): entries per tenant and acting principal (`ownerId`), with an optional expiry. */
  memories: ['tenantId', 'ownerId', 'expiresAt'],
  /** Status an operator set on a tool or skill version (FEAT-074), so it survives a restart and reaches every worker. */
  lifecycle: ['kind'],
} as const satisfies Record<string, readonly string[]>;

export type CollectionName = keyof typeof STORE_COLLECTIONS;
export type IndexField<C extends CollectionName> =
  (typeof STORE_COLLECTIONS)[C][number];
export type IndexValue = string | number | null;

export interface StoredDocument<T> {
  id: string;
  /** Starts at 1 and increases by one per update (compare-and-swap token). */
  revision: number;
  /**
   * Store-wide order of committed inserts: a reader paging with `afterSeq` never skips a row that commits later.
   * Inside the inserting transaction an adapter may expose a provisional value; the committed value is final.
   */
  seq: number;
  value: T;
}

export interface FindOptions<C extends CollectionName> {
  where?: Partial<Record<IndexField<C>, IndexValue>>;
  /** Inclusive range on one indexed field (e.g. due wake-ups: dueAt <= now). */
  range?: { field: IndexField<C>; gte?: IndexValue; lte?: IndexValue };
  orderBy?: 'seq' | IndexField<C>;
  /** Reverse the order (newest first for `seq`; nulls last for a field): with `limit`, the last N without reading all. */
  descending?: boolean;
  afterSeq?: number;
  /** Only rows committed before this one (`seq < beforeSeq`): the page after a `descending` page by `seq`. */
  beforeSeq?: number;
  limit?: number;
}

export interface StoreTx {
  get<T>(
    collection: CollectionName,
    id: string,
  ): Promise<StoredDocument<T> | undefined>;
  /**
   * Fails StaleRevision (`reason: "exists"`) when the ID is taken. An adapter may buffer the write and report the
   * failure at a later call in the same transaction or when the transaction commits, so do not catch a write
   * failure inside the callback and carry on: let the transaction fail.
   */
  insert<T>(
    collection: CollectionName,
    id: string,
    value: T,
  ): Promise<StoredDocument<T>>;
  /** Compare-and-swap; fails StaleRevision when `expectedRevision` is not current (possibly later, as for insert). */
  update<T>(
    collection: CollectionName,
    id: string,
    expectedRevision: number,
    value: T,
  ): Promise<StoredDocument<T>>;
  remove(
    collection: CollectionName,
    id: string,
    expectedRevision: number,
  ): Promise<void>;
  find<T, C extends CollectionName = CollectionName>(
    collection: C,
    options?: FindOptions<C>,
  ): Promise<StoredDocument<T>[]>;
}

export interface Store {
  /** Durability the adapter itself provides across a process restart. */
  readonly durability: 'none' | 'durable-acceptance' | 'durable-execution';
  /**
   * Runs `fn` atomically. A thrown error rolls back every write made through `tx`.
   *
   * The store's own failures are Errors v1 codes, because the runtime acts on them (FIX-093): `ProviderUnavailable` or
   * `Timeout` while it cannot answer, which a worker waits out with the work it holds; `ProviderUnavailable` with
   * `reason: "closed"` once it is closed ({@link storeClosed}), which no waiting mends; `StaleRevision` with
   * `reason: "serialization"` when it has given up on a conflict. `kind: "store"` in the details of the first and the
   * last tells them from another provider's failure: only then does the runtime also make a handler's call again
   * (FIX-103). A call of `tx` that meets such a failure throws it as well, and the transaction fails whatever `fn` makes
   * of it. An outage during the commit can hide that the commit succeeded.
   *
   * Operations that `fn` starts together take effect in the order of the calls. One that comes once `fn` has returned or
   * thrown is refused with {@link transactionEnded}, as when the other branch of a `Promise.all` has failed (FIX-106).
   */
  transaction<T>(fn: (tx: StoreTx) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

/** Extracts the indexed fields of a document value; missing fields index as null. */
export function indexValues(
  collection: CollectionName,
  value: unknown,
): Record<string, IndexValue> {
  const out: Record<string, IndexValue> = {};
  const v = (value ?? {}) as Record<string, unknown>;
  for (const field of STORE_COLLECTIONS[collection]) {
    const raw = v[field];
    if (raw === undefined || raw === null) out[field] = null;
    else if (typeof raw === 'string' || typeof raw === 'number')
      out[field] = raw;
    else if (typeof raw === 'boolean') out[field] = raw ? 1 : 0;
    else
      throw new AgentropyError(
        'Internal',
        `Indexed field ${collection}.${field} must be a scalar`,
      );
  }
  return out;
}

export const staleRevision = (
  collection: string,
  id: string,
  reason: 'exists' | 'missing' | 'revision',
  expected?: number,
  actual?: number,
) =>
  new AgentropyError('StaleRevision', `${collection}/${id}: ${reason}`, {
    details: {
      collection,
      reason,
      ...(expected !== undefined ? { expectedRevision: expected } : {}),
      ...(actual !== undefined ? { actualRevision: actual } : {}),
    },
  });

/** A store that has been closed. `reason: "closed"` tells it from an outage: waiting does not help. */
export const storeClosed = () =>
  new AgentropyError('ProviderUnavailable', 'Store is closed', {
    details: { reason: 'closed' },
  });

/**
 * An operation that comes after the end of its transaction. Carried out, it would take effect on its own, or in whatever
 * transaction runs by then.
 */
export const transactionEnded = () =>
  new AgentropyError(
    'Internal',
    'The transaction has ended; its callback must await every operation',
  );

/** A FIFO async mutex: transactions on one store never interleave. */
export class AsyncMutex {
  private tail: Promise<void> = Promise.resolve();
  run<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.tail.then(fn);
    this.tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }
}

function compare(a: IndexValue, b: IndexValue): number {
  if (a === b) return 0;
  if (a === null) return -1;
  if (b === null) return 1;
  return a < b ? -1 : 1;
}

/** Reference adapter (durability "none"): everything is lost when the process exits. */
export class MemoryStore implements Store {
  readonly durability = 'none' as const;
  private data = new Map<
    CollectionName,
    Map<string, StoredDocument<unknown>>
  >();
  private seq = 0;
  private closed = false;
  private readonly mutex = new AsyncMutex();

  transaction<T>(fn: (tx: StoreTx) => Promise<T>): Promise<T> {
    return this.mutex.run(async () => {
      if (this.closed) throw storeClosed();
      // Rolling back replays an undo log of what this transaction changed, newest first, instead of copying the
      // whole store before every transaction: the cost follows the documents touched. Stored documents are never
      // modified in place (a write replaces the object), so keeping the previous object is enough.
      const undo: (() => void)[] = [];
      const seq = this.seq;
      const state = { ended: false };
      try {
        return await fn(this.tx(undo, state));
      } catch (err) {
        for (let i = undo.length - 1; i >= 0; i--) undo[i]!();
        this.seq = seq;
        throw err;
      } finally {
        state.ended = true;
      }
    });
  }

  async close(): Promise<void> {
    this.closed = true;
  }

  private col(c: CollectionName) {
    let m = this.data.get(c);
    if (!m) this.data.set(c, (m = new Map()));
    return m;
  }

  private tx(undo: (() => void)[], state: { ended: boolean }): StoreTx {
    const col = (c: CollectionName) => {
      if (state.ended) throw transactionEnded();
      return this.col(c);
    };
    return {
      get: async <T>(c: CollectionName, id: string) =>
        structuredClone(col(c).get(id)) as StoredDocument<T> | undefined,
      insert: async <T>(c: CollectionName, id: string, value: T) => {
        if (col(c).has(id)) throw staleRevision(c, id, 'exists');
        indexValues(c, value);
        const doc: StoredDocument<T> = {
          id,
          revision: 1,
          seq: ++this.seq,
          value: structuredClone(value),
        };
        this.col(c).set(id, doc);
        undo.push(() => void this.col(c).delete(id));
        return structuredClone(doc);
      },
      update: async <T>(
        c: CollectionName,
        id: string,
        expected: number,
        value: T,
      ) => {
        const cur = col(c).get(id);
        if (!cur) throw staleRevision(c, id, 'missing', expected);
        if (cur.revision !== expected)
          throw staleRevision(c, id, 'revision', expected, cur.revision);
        indexValues(c, value);
        const doc: StoredDocument<T> = {
          id,
          revision: cur.revision + 1,
          seq: cur.seq,
          value: structuredClone(value),
        };
        this.col(c).set(id, doc);
        undo.push(() => void this.col(c).set(id, cur));
        return structuredClone(doc);
      },
      remove: async (c: CollectionName, id: string, expected: number) => {
        const cur = col(c).get(id);
        if (!cur) throw staleRevision(c, id, 'missing', expected);
        if (cur.revision !== expected)
          throw staleRevision(c, id, 'revision', expected, cur.revision);
        this.col(c).delete(id);
        undo.push(() => void this.col(c).set(id, cur));
      },
      find: async <T, C extends CollectionName>(
        c: C,
        o: FindOptions<C> = {},
      ) => {
        let docs = [...col(c).values()].map((d) => ({
          d,
          idx: indexValues(c, d.value),
        }));
        for (const [field, v] of Object.entries(o.where ?? {}))
          docs = docs.filter((x) => x.idx[field] === v);
        if (o.range) {
          const { field, gte, lte } = o.range;
          docs = docs.filter(
            (x) =>
              x.idx[field] !== null &&
              (gte === undefined || compare(x.idx[field]!, gte) >= 0) &&
              (lte === undefined || compare(x.idx[field]!, lte) <= 0),
          );
        }
        if (o.afterSeq !== undefined)
          docs = docs.filter((x) => x.d.seq > o.afterSeq!);
        if (o.beforeSeq !== undefined)
          docs = docs.filter((x) => x.d.seq < o.beforeSeq!);
        const by = o.orderBy ?? 'seq';
        docs.sort((a, b) =>
          by === 'seq'
            ? a.d.seq - b.d.seq
            : compare(a.idx[by]!, b.idx[by]!) || a.d.seq - b.d.seq,
        );
        if (o.descending) docs.reverse();
        return structuredClone(
          docs.slice(0, o.limit ?? docs.length).map((x) => x.d),
        ) as StoredDocument<T>[];
      },
    };
  }
}
