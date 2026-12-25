/**
 * The effect journal (Agent v1 "Idempotent side effects", R-34): what a task has done, by step key, in the `effects`
 * collection. A step key names one effect of the task. Asked for again, by a later attempt or activation, the step
 * gives the result of the first time and does nothing (FIX-101).
 *
 * `journaled` is for an effect inside the store, which commits together with its entry. `once` is for a call that leaves
 * it: the entry is written when the call has returned, however long the store is away by then (FIX-103). A crash in
 * between repeats the call, and only a provider that honors the idempotency key makes that harmless. `doStep` is for
 * what can be either, a delegation.
 */
import { randomUUID } from 'node:crypto';
import {
  AgentropyError,
  digestOf,
  toAgentropyError,
  type CapabilityInvocationContext,
  type Store,
  type StoredDocument,
  type StoreTx,
} from '@agentropy/core';
import { isStoreOutage, pause } from './outage.js';
import type { TaskRecord, TaskService } from './task-service.js';

/** A step of a task: its key, and the run of the handler that asks for it. */
export interface Step {
  key: string;
  activation?: number;
  executionId: string;
}

export interface EffectRecord {
  taskId: string;
  operation: string;
  stepKey?: string;
  /** The tool of a `tool-use.call`: a step key is kept apart per tool. */
  toolId?: string;
  /** Digest of the request; absent when requests are not compared or this one has no JSON form. */
  fingerprint?: string;
  /** The run of the handler that asked for it last. */
  step?: Omit<Step, 'key'>;
  result: unknown;
  at: string;
}

/** A step as the journal knows it. */
export interface JournalStep extends Step {
  /** The signal of the run, which stands for it. */
  run: AbortSignal;
  taskId: string;
  operation: string;
  toolId?: string;
  /** One entry per value; derived from the step's idempotency key. */
  id: string;
  /** Absent for an operation that does not compare requests. */
  fingerprint?: string;
}

/**
 * What a step has done answers whoever asks for the same. Another request fails `IdempotencyConflict`: the old result
 * would hide that its effect never happened, as when every round of a loop, or every event of a monitor, has the same
 * step key. The exception is a later attempt of the activation that did the step. A model may word its request
 * differently there, but the step is done.
 */
function assertAnswers(record: EffectRecord, step: JournalStep): void {
  const { fingerprint: before, step: last } = record;
  const { fingerprint } = step;
  const retried =
    last !== undefined &&
    last.activation === step.activation &&
    last.executionId !== step.executionId;
  if (
    before !== undefined &&
    fingerprint !== undefined &&
    before !== fingerprint &&
    !retried
  )
    throw new AgentropyError(
      'IdempotencyConflict',
      `Step key "${step.key}" was used for a different request: give every effect of the task its own`,
    );
}

/** Hands the result of a step to the run that asks for it now. */
async function answer(
  tx: StoreTx,
  done: StoredDocument<EffectRecord>,
  step: JournalStep,
): Promise<void> {
  assertAnswers(done.value, step);
  if (done.value.step?.executionId === step.executionId) return;
  // From here on the step is this run's: it cannot use the key for two requests either.
  await tx.update<EffectRecord>('effects', done.id, done.revision, {
    ...done.value,
    ...(step.fingerprint !== undefined
      ? { fingerprint: step.fingerprint }
      : {}),
    step: askedBy(step),
  });
}

/** The part of a step that its entry keeps. */
const askedBy = ({
  activation,
  executionId,
}: Step): NonNullable<EffectRecord['step']> => ({
  ...(activation !== undefined ? { activation } : {}),
  executionId,
});

/** Digest of a request, or undefined when it has no JSON form (a cycle, a BigInt). */
export function fingerprintOf(request: unknown): string | undefined {
  try {
    return digestOf(request);
  } catch {
    return undefined;
  }
}

/** What was made under an idempotency key answers the request it was made for, and no other. */
export function assertSameRequest(
  made: { fingerprint: string },
  fingerprint: string,
): void {
  if (made.fingerprint !== fingerprint)
    throw new AgentropyError(
      'IdempotencyConflict',
      'Idempotency key reused with a different request',
    );
}

/**
 * Platform-internal effect journal: runs `effect` at most once per idempotency key, in the same transaction
 * as the journal write, and returns the original result on replay.
 */
export async function journaled<T>(
  tasks: TaskService,
  ctx: CapabilityInvocationContext,
  operation: string,
  effect: (
    tx: StoreTx,
    task: { id: string; revision: number; value: TaskRecord },
  ) => Promise<T>,
): Promise<T> {
  if (!ctx.idempotencyKey)
    throw new AgentropyError(
      'SchemaViolation',
      `${operation} requires a stepKey`,
      {
        details: { reason: 'missingStepKey' },
      },
    );
  const effectId = `effect:${ctx.idempotencyKey}`;
  return tasks.o.store.transaction(async (tx) => {
    const done = await tx.get<EffectRecord>('effects', effectId);
    if (done) return done.value.result as T;
    const task = await tx.get<TaskRecord>('tasks', ctx.taskId);
    if (!task || task.value.tenantId !== ctx.tenantId)
      throw new AgentropyError('NotFound', 'Task not found');
    const result = await effect(tx, task);
    await tx.insert<EffectRecord>('effects', effectId, {
      taskId: ctx.taskId,
      operation,
      ...(ctx.stepKey ? { stepKey: ctx.stepKey } : {}),
      result,
      at: tasks.o.now(),
    });
    return result;
  });
}

/** A step from the moment a handler asks for it until it is on record. */
interface StepUnderWay {
  id: string;
  /** It has been done outside the store, so only the record is missing. */
  made: boolean;
  ended: Promise<unknown>;
  /** The record that the store has refused: the run, at least, goes by it to its end. */
  refused?: EffectRecord;
}

/** Per run of a handler. */
const underWay = new WeakMap<AbortSignal, Set<StepUnderWay>>();

/** Waits until all that a run is known to have done outside the store is on record. */
export async function recorded(run: AbortSignal): Promise<void> {
  const steps = [...(underWay.get(run) ?? [])];
  await Promise.all(steps.filter((s) => s.made).map((s) => s.ended));
}

export interface Journal {
  store: Store;
  now: () => string;
  /** Told of a step that is done and could not be recorded. */
  report?: (err: unknown) => void;
}

/** How the work of a step puts the step on record. */
export interface Entry<T> {
  /** Adds the entry of the step to the transaction that commits its effect or, after a call that left the store, ends it. */
  add: (tx: StoreTx, result: T) => Promise<void>;
  /**
   * Makes the write that follows a call that left the store. It waits for the store as long as that is away (FIX-103),
   * also when the handler has been stopped meanwhile: nobody can make up for a missing record later. A write that fails
   * is reported, with `details` that lead to what has been done.
   */
  record: <R>(
    write: () => Promise<R>,
    details?: Record<string, string>,
  ) => Promise<R>;
}

/**
 * Does a step of a task once: the journal is asked first, and only then `work`, which sees to the entry. A run that asks
 * for a step while it is under way gets it once that is on record.
 */
export function doStep<T>(
  { store, now, report }: Journal,
  step: JournalStep,
  work: (entry: Entry<T>) => Promise<T>,
): Promise<T> {
  const { id, run } = step;
  const lookUp = () =>
    store.transaction(async (tx) => {
      const doc = await tx.get<EffectRecord>('effects', id);
      if (doc) await answer(tx, doc, step);
      return doc?.value;
    });
  const recordOf = (result: T): EffectRecord => ({
    taskId: step.taskId,
    operation: step.operation,
    stepKey: step.key,
    ...(step.toolId ? { toolId: step.toolId } : {}),
    ...(step.fingerprint !== undefined
      ? { fingerprint: step.fingerprint }
      : {}),
    step: askedBy(step),
    result,
    at: now(),
  });
  const add = async (tx: StoreTx, result: T) => {
    // Two runs have done the step when one lost its lease meanwhile: each goes on with its own result.
    if (await tx.get('effects', id)) return;
    await tx.insert<EffectRecord>('effects', id, recordOf(result));
  };
  const steps = underWay.get(run) ?? new Set();
  underWay.set(run, steps);
  const same = () => [...steps].filter((s) => s.id === id);
  const before = same().at(-1);
  const mine: StepUnderWay = { id, made: false, ended: noWait };
  const done = (async () => {
    await before?.ended;
    const refused = same().find((s) => s.refused)?.refused;
    if (refused) assertAnswers(refused, step);
    const earlier = refused ?? (await lookUp());
    if (earlier) return earlier.result as T;
    try {
      let missing = false;
      const result = await work({
        add,
        record: async (write, details) => {
          mine.made = true;
          try {
            return await keepWriting(store, write);
          } catch (err) {
            missing = true;
            const failure = notRecorded(step, err, details);
            report?.(failure);
            throw failure;
          }
        },
      });
      if (missing) mine.refused = recordOf(result);
      return result;
    } catch (err) {
      // It can fail because another run of the task, one that lost its lease, has done the step meanwhile.
      const meanwhile = await lookUp().catch(() => undefined);
      if (!meanwhile) throw err;
      return meanwhile.result as T;
    }
  })();
  mine.ended = done
    .catch(() => undefined)
    .finally(() => {
      if (!mine.refused) steps.delete(mine);
    });
  steps.add(mine);
  return done;
}
const noWait = Promise.resolve();

const notRecorded = (
  { key, operation, taskId }: JournalStep,
  cause: unknown,
  details?: Record<string, string>,
) => {
  const { code, message } = toAgentropyError(cause);
  return new AgentropyError(
    code,
    `Step "${key}" of ${taskId} (${operation}) is done, but the store has refused its record: ${message}`,
    {
      details: {
        kind: 'effect-record',
        taskId,
        operation,
        stepKey: key,
        ...details,
      },
      cause,
    },
  );
};

/**
 * Makes a call that leaves the store once per step of the task, and records what it returns. The handler gets the JSON
 * form of the result, which is what a later attempt gets from the journal; a result that has none is not recorded.
 */
export const once = <T>(
  journal: Journal,
  step: JournalStep,
  call: () => Promise<T>,
): Promise<T> =>
  doStep<T>(journal, step, async ({ add, record }) => {
    const returned = await call();
    let result: T;
    try {
      result = JSON.parse(JSON.stringify(returned)) as T;
    } catch {
      return returned;
    }
    // Without a record the call has had its effect all the same, and a step that failed now would only be repeated the
    // sooner.
    await record(() =>
      journal.store.transaction((tx) => add(tx, result)),
    ).catch(() => undefined);
    return result;
  });

/** For how long a write is tried that the store refuses while it takes others. */
const REFUSED_MS = 5_000;

/**
 * Makes a write again for as long as the store is away. One that the store refuses while it takes others, because it is
 * too large to be written in time, say, is given up: a task whose record is never written could not be stopped.
 */
async function keepWriting<R>(
  store: Store,
  write: () => Promise<R>,
): Promise<R> {
  let refusedSince: number | undefined;
  for (let tries = 0; ; tries++) {
    try {
      return await write();
    } catch (err) {
      if (!isStoreOutage(err)) throw err;
      if (await takesWrites(store)) {
        refusedSince ??= performance.now();
        if (performance.now() - refusedSince >= REFUSED_MS) throw err;
      } else refusedSince = undefined;
    }
    await pause(tries);
  }
}

/** A read would not tell: a server that has become a standby, or whose disk is full, still answers one. */
const takesWrites = (store: Store): Promise<boolean> =>
  store
    .transaction(async (tx) => {
      const probe = await tx.insert('effects', `probe:${randomUUID()}`, {
        taskId: '',
      });
      await tx.remove('effects', probe.id, probe.revision);
    })
    .then(
      () => true,
      () => false,
    );
