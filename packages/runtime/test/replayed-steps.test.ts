// FIX-101: a step key names one effect of the task. A later attempt or activation that asks for the step again gets the
// result of the first time: a mail is not sent twice, a child is not delegated twice, and a cancelled child is no error.
import {
  AgentropyError,
  BUILTIN_PROFILES,
  MemoryStore,
  type AgentContext,
  type AgentDisposition,
  type AgentInvocation,
  type Store,
  type TaskHandle,
  type TaskSnapshot,
  type ToolDescriptor,
  type TrustedPrincipal,
} from '@agentropy/core';
import { FakeAudit, FakeClock, FakePolicy } from '@agentropy/testkit';
import { describe, expect, it, vi } from 'vitest';
import {
  createLocalApp,
  DefaultToolExecutor,
  InMemoryToolRegistry,
  ToolProviderRegistry,
  type RuntimeLimits,
} from '../src/index.js';
import { once, type EffectRecord, type Step } from '../src/effects.js';
import { DirectToolProvider } from '../src/tools.js';
import { alice, code, sqliteTempStore } from './harness.js';

const admin: TrustedPrincipal = {
  id: 'root',
  type: 'service',
  tenantId: 't-1',
};

type Handle = (
  inv: AgentInvocation,
  ctx: AgentContext,
) => Promise<AgentDisposition<unknown>>;

const done = (output: unknown): AgentDisposition<unknown> => ({
  kind: 'completed',
  output,
});
const later = (): never => {
  throw new AgentropyError('ProviderUnavailable', 'a later step failed');
};

/** An app with an SMTP-like provider, which ignores idempotency keys, and one agent. */
async function setup(
  handle: Handle,
  tool: Partial<ToolDescriptor> = {},
  reply: (n: number, input: unknown) => unknown = (n) => ({ messageId: n }),
  limits: Partial<RuntimeLimits> = {},
) {
  const reported: string[] = [];
  const clock = new FakeClock('2026-12-25T00:00:00.000Z');
  const pdp = new FakePolicy();
  const audit = new FakeAudit();
  const security = { pdp, audit, now: clock.iso };
  const registry = new InMemoryToolRegistry(security, () => true);
  const providers = new ToolProviderRegistry();
  const calls: unknown[] = [];
  const send = (input: unknown) => {
    calls.push(input);
    return reply(calls.length, input);
  };
  const direct = new DirectToolProvider({ send });
  providers.register({
    id: 'smtp',
    version: '1.0.0',
    features: {
      protocol: 'smtp',
      protocolVersion: '1',
      cancellation: false,
      idempotencyKeys: false,
      streaming: false,
    },
    invoke: (...args) => direct.invoke(...args),
  });
  for (const id of ['mail.send', 'sms.send']) {
    const d: ToolDescriptor = {
      id,
      version: '1.0.0',
      description: id,
      inputSchema: true,
      effect: 'external',
      idempotency: 'at-least-once',
      permission: `tool:${id}:call`,
      ...tool,
    };
    await registry.register(
      d,
      [
        {
          bindingId: 'b',
          toolId: id,
          toolVersion: '1.0.0',
          providerId: 'smtp',
          providerVersion: '1.0.0',
          config: { function: 'send' },
          default: true,
        },
      ],
      { publisher: 'acme', source: 'test' },
      admin,
    );
    await registry.activate({ id, version: '1.0.0' }, admin);
  }
  const app = createLocalApp({
    store: sqliteTempStore(),
    pdp,
    audit,
    now: clock.iso,
    profiles: BUILTIN_PROFILES,
    tools: {
      registry,
      providers,
      executor: new DefaultToolExecutor({ ...security, registry, providers }),
    },
    limits,
    runtime: { onError: (e) => reported.push(e.code) },
  });
  const define = (id: string, h: Handle, inputSchema: unknown = true) =>
    app.define(
      {
        id,
        version: '1.0.0',
        displayName: id,
        profile: { id: 'task', version: '1.0.0' },
        implementation: {
          providerId: 'native-ts',
          providerVersion: '1.0.0',
          artifact: { id, version: '1.0.0' },
        },
        capabilities: [
          { id: 'tool-use', versionRange: '^1.0.0' },
          { id: 'delegation', versionRange: '^1.0.0' },
        ],
        tools: [
          { id: 'mail.send', versionRange: '^1.0.0' },
          { id: 'sms.send', versionRange: '^1.0.0' },
        ],
        inputSchema: inputSchema as true,
        runtimeRequirements: { guarantees: [] },
        policyRef: { id: 'default', version: '1.0.0' },
        retryPolicy: {
          maxAttempts: 3,
          backoff: { initialMs: 1000, maxMs: 1000, multiplier: 1 },
        },
      },
      { handle: h },
    );
  define('agent', handle);
  /** Delegates to the agent and runs it, with every retry and timer that comes due. */
  const run = async (rounds = 6) => {
    const { taskId } = await app.delegate(
      {
        target: { definition: { id: 'agent', version: '1.0.0' } },
        input: {},
        idempotencyKey: 'k',
        correlationId: 'c',
      },
      alice,
    );
    for (let i = 0; i < rounds; i++) {
      await app.runUntilIdle();
      clock.advanceBy(1000);
    }
    return app.getTask(taskId, alice);
  };
  return { app, audit, calls, clock, define, reported, run };
}

const mail = (ctx: AgentContext, input: unknown, stepKey = 'mail') =>
  ctx.capabilities
    .invoke<unknown, { output: { messageId: number } }>(
      'tool-use',
      'call',
      { toolId: 'mail.send', input },
      { stepKey },
    )
    .then((r) => r.output.messageId);

describe('a tool call with an effect is made once per step', () => {
  it('a retried attempt gets the result of the attempt before, also when it words its request differently', async () => {
    const got: number[] = [];
    const s = await setup(async (inv, ctx) => {
      got.push(await mail(ctx, { text: `Hello, try ${inv.attempt}` }));
      if (inv.attempt < 3) later();
      return done({ mailed: got.at(-1) });
    });
    const task = await s.run();
    expect(task.status).toBe('completed');
    expect(s.calls).toEqual([{ text: 'Hello, try 1' }]);
    expect(got).toEqual([1, 1, 1]);
    expect(await s.app.listEffects(task.taskId, alice)).toEqual([
      {
        operation: 'tool-use.call',
        stepKey: 'mail',
        toolId: 'mail.send',
        at: '2026-12-25T00:00:00.000Z',
      },
    ]);
    // One call, one audit intent: a step that is not done again is not announced again either.
    expect(s.audit.events.filter((e) => e.type === 'tool.invoke')).toHaveLength(
      1,
    );
  });

  it('a later activation gets it too, and one that asks for something else under the key fails and says why', async () => {
    const seen: unknown[] = [];
    const s = await setup(async (inv, ctx) => {
      const text = inv.activation < 3 ? 'pay 100' : 'pay 200';
      seen.push(await mail(ctx, { text }).catch((e: Error) => e.message));
      if (inv.activation === 3) return done({});
      return {
        kind: 'waiting',
        wakeup: { anyOf: [{ kind: 'timer', at: s.clock.iso() }] },
        checkpoint: {},
      };
    });
    await s.run();
    expect(seen).toEqual([1, 1, expect.stringContaining('Step key "mail"')]);
    expect(s.calls).toEqual([{ text: 'pay 100' }]);
  });

  it('one attempt cannot use a step key for two requests: the second fails before it is made', async () => {
    const s = await setup(async (_inv, ctx) => {
      for (const to of ['ada', 'bob']) await mail(ctx, { to });
      return done({});
    });
    const task = await s.run();
    expect(task).toMatchObject({
      status: 'failed',
      outcome: { code: 'IdempotencyConflict' },
    });
    expect(s.calls).toEqual([{ to: 'ada' }]);
  });

  it('nor for two requests at the same time, or in a later attempt that was given the first result', async () => {
    const parallel = await setup(async (_inv, ctx) => {
      await Promise.all(['ada', 'bob'].map((to) => mail(ctx, { to })));
      return done({});
    });
    expect((await parallel.run()).outcome?.code).toBe('IdempotencyConflict');
    expect(parallel.calls).toEqual([{ to: 'ada' }]);

    const retried = await setup(async (inv, ctx) => {
      await mail(ctx, { to: 'ada' });
      if (inv.attempt === 1) later();
      await mail(ctx, { to: 'bob' });
      return done({});
    });
    expect((await retried.run()).outcome?.code).toBe('IdempotencyConflict');
    expect(retried.calls).toEqual([{ to: 'ada' }]);
  });

  it('a call that fails is not recorded, so the next attempt makes it', async () => {
    const s = await setup(
      async (_inv, ctx) => done({ mailed: await mail(ctx, {}) }),
      {},
      (n) => {
        if (n < 3) throw new AgentropyError('ProviderUnavailable', 'later');
        return { messageId: n };
      },
    );
    const task = await s.run();
    expect(task.status).toBe('completed');
    expect(s.calls).toHaveLength(3);
    expect(await s.app.listEffects(task.taskId, alice)).toHaveLength(1);
  });

  it('a call whose output does not fit the schema of the tool has had its effect, and fails again without having it again', async () => {
    const got: unknown[] = [];
    const s = await setup(
      async (_inv, ctx) => {
        await mail(ctx, {}).catch(({ code, message, details }) =>
          got.push({ code, message, details }),
        );
        return later();
      },
      { outputSchema: { type: 'object', required: ['receipt'] } },
    );
    const { status, taskId } = await s.run();
    expect(status).toBe('failed');
    expect(s.calls).toHaveLength(1);
    expect(got).toHaveLength(3);
    expect(got[0]).toMatchObject({
      code: 'SchemaViolation',
      details: { reason: 'toolOutput' },
    });
    expect(got[1]).toEqual(got[0]);
    expect(got[2]).toEqual(got[0]);
    expect(await s.app.listEffects(taskId, alice)).toMatchObject([
      { operation: 'tool-use.call', stepKey: 'mail', toolId: 'mail.send' },
    ]);
  });

  it('two tools under one step key are two effects', async () => {
    const s = await setup(async (inv, ctx) => {
      for (const toolId of ['mail.send', 'sms.send'])
        await ctx.capabilities.invoke(
          'tool-use',
          'call',
          { toolId, input: { via: toolId } },
          { stepKey: 'tell' },
        );
      if (inv.attempt === 1) later();
      return done({});
    });
    expect((await s.run()).status).toBe('completed');
    expect(s.calls).toEqual([{ via: 'mail.send' }, { via: 'sms.send' }]);
  });

  it('a read is made every time, because what it returned before may be out of date', async () => {
    const s = await setup(
      async (inv, ctx) => {
        const n = await mail(ctx, {});
        if (inv.attempt === 1) later();
        return done({ n });
      },
      { effect: 'read', idempotency: 'idempotent' },
    );
    const task = await s.run();
    expect(await s.app.getResult(task.taskId, alice)).toEqual({ n: 2 });
    expect(await s.app.listEffects(task.taskId, alice)).toEqual([]);
  });

  it('every attempt sees the same form of a result; one that has no JSON form is not recorded', async () => {
    const at: unknown[] = [];
    const call = async (ctx: AgentContext) =>
      (
        await ctx.capabilities.invoke<unknown, { output: { at?: unknown } }>(
          'tool-use',
          'call',
          { toolId: 'mail.send', input: {} },
          { stepKey: 'mail' },
        )
      ).output;
    const dated = await setup(
      async (inv, ctx) => {
        at.push((await call(ctx)).at);
        if (inv.attempt === 1) later();
        return done({});
      },
      {},
      () => ({ at: new Date(0) }),
    );
    await dated.run();
    expect(at).toEqual([
      '1970-01-01T00:00:00.000Z',
      '1970-01-01T00:00:00.000Z',
    ]);
    expect(dated.calls).toHaveLength(1);

    const big = await setup(
      async (inv, ctx) => {
        const { at } = await call(ctx);
        if (inv.attempt === 1) later();
        return done({ big: typeof at });
      },
      {},
      () => ({ at: 1n }),
    );
    const task = await big.run();
    expect(await big.app.getResult(task.taskId, alice)).toEqual({
      big: 'bigint',
    });
    expect(big.calls).toHaveLength(2);
  });
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** A reply that takes its time. */
const slowly = (ms: number) => async (n: number) => {
  await sleep(ms);
  return { messageId: n };
};

describe('an activation is over when the calls it has started are', () => {
  it('a call that is under way when another one fails is not made again by the retry', async () => {
    const got: number[] = [];
    const s = await setup(
      async (inv, ctx) => {
        const [id] = await Promise.all([
          mail(ctx, {}),
          inv.attempt === 1 ? Promise.resolve().then(later) : null,
        ]);
        got.push(id);
        return done({});
      },
      {},
      slowly(30),
    );
    expect((await s.run()).status).toBe('completed');
    expect(got).toEqual([1]);
    expect(s.calls).toHaveLength(1);
  });

  it('nor by the next activation, when the handler has not waited for it', async () => {
    const got: unknown[] = [];
    const s = await setup(
      async (inv, ctx) => {
        got.push(await Promise.race([mail(ctx, {}), sleep(5)]));
        if (inv.activation === 2) return done({});
        return {
          kind: 'waiting',
          checkpoint: null,
          wakeup: {
            anyOf: [{ kind: 'timer', at: new Date(0).toISOString() }],
          },
        };
      },
      {},
      slowly(30),
    );
    expect((await s.run()).status).toBe('completed');
    expect(got).toEqual([undefined, 1]);
    expect(s.calls).toHaveLength(1);
  });

  it('two calls for one step at a time are one, and both get its result', async () => {
    let got: number[] = [];
    const s = await setup(
      async (_inv, ctx) => {
        got = await Promise.all([1, 2, 3].map(() => mail(ctx, {})));
        return done({});
      },
      {},
      slowly(10),
    );
    expect((await s.run()).status).toBe('completed');
    expect(got).toEqual([1, 1, 1]);
    expect(s.calls).toHaveLength(1);
  });

  it('if the first of them fails, the next one is made', async () => {
    let got: PromiseSettledResult<number>[] = [];
    const s = await setup(
      async (_inv, ctx) => {
        got = await Promise.allSettled([1, 2, 3].map(() => mail(ctx, {})));
        return done({});
      },
      {},
      async (n) => {
        await sleep(5);
        if (n === 1) throw new AgentropyError('ProviderUnavailable', 'later');
        return { messageId: n };
      },
    );
    expect((await s.run()).status).toBe('completed');
    expect(got).toMatchObject([
      { status: 'rejected' },
      { value: 2 },
      { value: 2 },
    ]);
    expect(s.calls).toHaveLength(2);
  });

  it('after that it starts nothing more: what it left running cannot act beside the next attempt', async () => {
    let left = '';
    const s = await setup(async (inv, ctx) => {
      const helper = async () => {
        await sleep(20);
        return mail(ctx, { attempt: inv.attempt });
      };
      if (inv.attempt === 1) {
        void code(helper()).then((c) => (left = c));
        later();
      }
      await sleep(40);
      await helper();
      return done({});
    });
    expect((await s.run()).status).toBe('completed');
    expect(left).toBe('StaleRevision');
    expect(s.calls).toEqual([{ attempt: 2 }]);
    expect(s.reported).toEqual(['StaleRevision']);
  });

  it('that goes for a handler that has been given up on, too', async () => {
    let left = '';
    const s = await setup(
      async (inv, ctx) => {
        if (inv.attempt === 1) {
          await sleep(180); // it does not look at its signal
          left = await code(mail(ctx, { attempt: 1 }));
        }
        return done({});
      },
      {},
      undefined,
      { maxActivationMs: 100, cancelGraceMs: 10 },
    );
    expect((await s.run()).status).toBe('completed');
    await sleep(120);
    expect(left).toBe('StaleRevision');
    expect(s.calls).toEqual([]);
  });

  it('a completed task does not wait for calls that are left, but they end; its context starts no more either', async () => {
    let context!: AgentContext;
    const s = await setup(
      async (_inv, ctx) => {
        context = ctx;
        void mail(ctx, {});
        await sleep(5);
        return done({});
      },
      {},
      slowly(60),
    );
    const task = await s.run(1);
    expect(task.status).toBe('completed');
    expect(await s.app.listEffects(task.taskId, alice)).toEqual([]);
    expect(await code(mail(context, {}, 'another'))).toBe('StaleRevision');
    expect(await code(context.progress.report({ message: 'late' }))).toBe(
      'StaleRevision',
    );
    await sleep(80);
    expect(await s.app.listEffects(task.taskId, alice)).toHaveLength(1);
    expect(s.calls).toHaveLength(1);
  });

  it('a call that never ends does not hold the task for ever', async () => {
    let calls = 0;
    const s = await setup(
      async (inv, ctx) => {
        if (inv.attempt > 1) return done({});
        void mail(ctx, {});
        await sleep(5);
        return later();
      },
      {},
      () => {
        calls++;
        return new Promise(() => {});
      },
      { maxActivationMs: 100, cancelGraceMs: 10 },
    );
    expect((await s.run()).status).toBe('completed');
    expect(calls).toBe(1);
  });
});

describe('delegation repeated by a retried attempt', () => {
  const delegate = (ctx: AgentContext, input: unknown, id = 'child') =>
    ctx.capabilities.invoke<unknown, TaskHandle>(
      'delegation',
      'delegate',
      { target: { definition: { id, version: '1.0.0' } }, input },
      { stepKey: 'research' },
    );
  const waitFor = (taskIds: string[]): AgentDisposition<unknown> => ({
    kind: 'waiting',
    wakeup: { anyOf: [{ kind: 'child-tasks', taskIds, mode: 'all' }] },
    checkpoint: {},
  });

  it('gets the child it has, whatever words or agent the model picks this time', async () => {
    const children: string[] = [];
    const s = await setup(async (inv, ctx) => {
      if (inv.wakeReason?.kind === 'child-tasks')
        return done(inv.wakeReason.children.map((c) => c.output));
      const { taskId } = await delegate(
        ctx,
        { question: `wording ${inv.attempt}` },
        inv.attempt === 3 ? 'other' : 'child',
      );
      children.push(taskId);
      if (inv.attempt < 3) later();
      return waitFor([taskId]);
    });
    s.define('child', async (inv) => done(inv.input));
    s.define('other', async () => done('other'));
    const task = await s.run();
    expect(task.outcome).toBeUndefined();
    expect(await s.app.getResult(task.taskId, alice)).toEqual([
      { question: 'wording 1' },
    ]);
    expect(new Set(children).size).toBe(1);
  });

  it('a different request in the same attempt, or in a later activation, still is a conflict', async () => {
    const codes: string[] = [];
    const s = await setup(async (inv, ctx) => {
      if (inv.activation === 1) {
        const { taskId } = await delegate(ctx, { q: 1 });
        codes.push(await code(delegate(ctx, { q: 2 })));
        return waitFor([taskId]);
      }
      codes.push(await code(delegate(ctx, { q: 1 })));
      codes.push(await code(delegate(ctx, { q: 3 })));
      return done({});
    });
    s.define('child', async (inv) => done(inv.input));
    expect((await s.run()).status).toBe('completed');
    expect(codes).toEqual([
      'IdempotencyConflict',
      'no-error',
      'IdempotencyConflict',
    ]);
  });

  it('cancelling a child again is not an error when it is cancelled, only when it ended otherwise', async () => {
    const seen: string[] = [];
    const s = await setup(async (inv, ctx) => {
      const { taskId } = await delegate(ctx, {});
      const cancel = () =>
        ctx.capabilities.invoke<unknown, TaskSnapshot>(
          'delegation',
          'cancel',
          { taskId },
          { stepKey: 'stop' },
        );
      if (inv.activation === 1) {
        seen.push((await cancel()).status);
        if (inv.attempt === 1) later();
        return waitFor([taskId]);
      }
      return done({});
    });
    s.define('child', async () => done({}));
    expect((await s.run()).status).toBe('completed');
    expect(seen).toEqual(['cancelled', 'cancelled']);

    const ended = await setup(async (inv, ctx) => {
      const { taskId } = await delegate(ctx, {});
      if (inv.activation === 1) return waitFor([taskId]);
      await ctx.capabilities.invoke(
        'delegation',
        'cancel',
        { taskId },
        { stepKey: 'stop' },
      );
      return done({});
    });
    ended.define('child', async () => done({}));
    expect((await ended.run()).outcome).toEqual({
      code: 'InvalidState',
      message: 'Task is completed',
    });
  });
});

const run = new AbortController().signal;

describe('who may be given the result of a step', () => {
  const first: Partial<EffectRecord> = {
    fingerprint: 'a',
    step: { activation: 1, executionId: 'x1' },
  };
  const ask = (activation: number, executionId: string): Step => ({
    key: 'k',
    activation,
    executionId,
  });
  const cases: [
    name: string,
    record: Partial<EffectRecord>,
    fingerprint: string,
    step: Step,
    ok: boolean,
  ][] = [
    ['the same request, same run', first, 'a', ask(1, 'x1'), true],
    ['the same request, later attempt', first, 'a', ask(1, 'x2'), true],
    ['the same request, later activation', first, 'a', ask(2, 'x2'), true],
    ['another request, same run', first, 'b', ask(1, 'x1'), false],
    ['another request, later attempt', first, 'b', ask(1, 'x2'), true],
    ['another request, later activation', first, 'b', ask(2, 'x2'), false],
    // Written before the upgrade: neither the request nor who made it is known.
    ['a record that compares nothing', {}, 'b', ask(2, 'x2'), true],
  ];
  it.each(cases)('%s', async (_name, known, fingerprint, step, ok) => {
    const store = new MemoryStore();
    const record = {
      taskId: 't',
      operation: 'op',
      result: 1,
      at: '',
      ...known,
    };
    await store.transaction((tx) => tx.insert('effects', 'e', record));
    let made = 0;
    const asked = once(
      { store, now: () => '' },
      { ...step, id: 'e', run, taskId: 't', operation: 'op', fingerprint },
      async () => ++made,
    );
    expect(await code(asked)).toBe(ok ? 'no-error' : 'IdempotencyConflict');
    expect(made).toBe(0);
    const kept = await store.transaction((tx) =>
      tx.get<EffectRecord>('effects', 'e'),
    );
    const { activation, executionId } = step;
    expect(kept!.value).toEqual(
      ok
        ? { ...record, fingerprint, step: { activation, executionId } }
        : record,
    );
  });
});

describe('the record of what a step has done outside the store', () => {
  it('waits for the store for as long as that is away, and is given up when the store has refused only it for 5 s', async () => {
    vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
    try {
      const inner = new MemoryStore();
      let state: 'up' | 'away' | 'refuses' = 'refuses';
      const failure = () =>
        new AgentropyError('Timeout', 'Too slow', {
          details: { kind: 'store' },
        });
      const store: Store = {
        durability: 'durable-execution',
        close: () => inner.close(),
        // Away as a standby is, or a server whose disk is full: it can still be read.
        transaction: (fn) =>
          inner.transaction((tx) =>
            fn({
              ...tx,
              insert: async (c, id, value) => {
                const refused = state === 'refuses' && !id.startsWith('probe:');
                if (state === 'away' || refused) throw failure();
                return tx.insert(c, id, value);
              },
            }),
          ),
      };
      const reported: unknown[] = [];
      const step = (id: string) => {
        const seen: { result?: unknown } = {};
        void once(
          { store, now: () => '', report: (err) => reported.push(err) },
          { id, key: id, run, taskId: 't', executionId: 'x', operation: 'op' },
          async () => 'sent',
        ).then((result) => (seen.result = result));
        return seen;
      };
      const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);
      const kept = async () =>
        (await inner.transaction((tx) => tx.find('effects', {}))).map(
          (d) => d.id,
        );

      const first = step('first');
      await pass(4_000);
      state = 'away';
      await pass(3_600_000);
      state = 'refuses'; // the 5 s begin again
      await pass(4_000);
      expect(first).toEqual({});
      state = 'up';
      await pass(1_000);
      expect(first).toEqual({ result: 'sent' });
      expect(reported).toEqual([]);
      expect(await kept()).toEqual(['first']);

      state = 'refuses';
      const second = step('second');
      await pass(4_900);
      expect(second).toEqual({});
      await pass(1_100);
      expect(second).toEqual({ result: 'sent' });
      expect(reported).toMatchObject([{ code: 'Timeout' }]);
      state = 'up';
      expect(await kept()).toEqual(['first']);
    } finally {
      vi.useRealTimers();
    }
  });
});
