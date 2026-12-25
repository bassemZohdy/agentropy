// FIX-103: what a handler asks for through its context waits for a store that cannot answer, and has its effect once,
// whichever answer the outage swallowed. FIX-104: a call nobody waits for does not end the process when it fails.
import { fileURLToPath } from 'node:url';
import {
  AgentropyError,
  BUILTIN_PROFILES,
  CAPABILITY_CATALOG,
  MemoryStore,
  STORE_COLLECTIONS,
  type AgentCommunicationProvider,
  type AgentContext,
  type AgentDisposition,
  type AgentInvocation,
  type CollectionName,
  type RemoteTaskState,
  type Store,
  type SkillAccess,
  type TaskHandle,
  type TaskSnapshot,
  type ToolDescriptor,
  type ToolExecutor,
  type TrustedPrincipal,
} from '@agentropy/core';
import {
  FakeAudit,
  FakeGrants,
  FakePolicy,
  FakeWorkflowEngine,
} from '@agentropy/testkit';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createLocalApp,
  DefaultCommunicationRouter,
  DefaultToolExecutor,
  DirectToolProvider,
  InMemorySkillRegistry,
  InMemoryToolRegistry,
  ToolProviderRegistry,
  type LocalApp,
  type LocalAppOptions,
  type TaskRecord,
} from '../src/index.js';
import { Downtime } from '../src/outage.js';
import { alice, code, harness } from './harness.js';

const SKILL = fileURLToPath(
  new URL('./fixtures/skills/pdf-processing', import.meta.url),
);
const admin: TrustedPrincipal = {
  id: 'root',
  type: 'service',
  tenantId: 't-1',
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const away = (details: Record<string, unknown> = { kind: 'store' }) =>
  new AgentropyError('ProviderUnavailable', 'Database unavailable', {
    details,
  });

/** What becomes of a transaction: it does not start, its audit record cannot be written, or its answer is lost. */
type Fault = 'refused' | 'unaudited' | 'unanswered';

/** A store in memory behind a line that can fail. */
function line() {
  const inner = new MemoryStore();
  let count = 0;
  let audited: number[] = [];
  let plan: { at: number; fault: Fault } | undefined;
  let failure: (() => Error) | undefined;
  const store: Store = {
    durability: 'durable-execution',
    close: () => inner.close(),
    transaction: async (fn) => {
      const n = ++count;
      const fault = plan && n === plan.at ? plan.fault : undefined;
      // The transaction after a lost one meets the same outage.
      if (failure || fault === 'refused' || (plan && n === plan.at + 1))
        throw (failure ?? away)();
      const result = await inner.transaction((tx) =>
        fn({
          ...tx,
          insert: async (c, id, value) => {
            if (c === 'audit') {
              audited.push(n);
              if (fault === 'unaudited') throw away();
            }
            return tx.insert(c, id, value);
          },
        }),
      );
      if (fault === 'unanswered') throw away();
      return result;
    },
  };
  return {
    store,
    inner,
    /** Counts the transactions from here on, and fails one of them. */
    watch: (next?: { at: number; fault: Fault }) => {
      count = 0;
      audited = [];
      plan = next;
    },
    /** How many there were, and which of them wrote an audit record. */
    seen: () => {
      const seen = { count, audited };
      plan = undefined;
      return seen;
    },
    down: (make: () => Error = away) => void (failure = make),
    up: () => void (failure = undefined),
    /** Rows per collection. */
    rows: () =>
      inner.transaction(async (tx) => {
        const rows: Record<string, number> = {};
        for (const c of Object.keys(STORE_COLLECTIONS) as CollectionName[]) {
          const { length } = await tx.find(c, {});
          if (length) rows[c] = length;
        }
        return rows;
      }),
  };
}

type Call = <O>(
  operation: string,
  input: unknown,
  stepKey?: string,
) => Promise<O>;
type Handle = (
  inv: AgentInvocation,
  ctx: AgentContext,
  call: Call,
) => Promise<AgentDisposition<unknown>>;

const done = (output: unknown = null): AgentDisposition<unknown> => ({
  kind: 'completed',
  output,
});

/** An app with every built-in operation. `outside` lists what has happened outside the store. */
async function setup(
  handle: Handle,
  l = line(),
  over: {
    options?: Partial<LocalAppOptions>;
    maxAttempts?: number;
    tool?: (input: unknown) => unknown;
    /** The host's own tool executor, around that of the runtime. */
    executor?: (own: ToolExecutor) => ToolExecutor;
  } = {},
) {
  const outside: string[] = [];
  const reported: string[] = [];
  const pdp = new FakePolicy();
  const security = {
    pdp,
    audit: new FakeAudit(),
    now: () => new Date().toISOString(),
  };

  const tools = new InMemoryToolRegistry(security, () => true, {
    store: l.store,
  });
  const providers = new ToolProviderRegistry();
  providers.register(
    new DirectToolProvider({
      run: async (input) => {
        outside.push('tool');
        return (await over.tool?.(input)) ?? { sent: outside.length };
      },
    }),
  );
  for (const [id, effect] of [
    ['mail.send', 'external'],
    ['crm.read', 'read'],
  ] as const) {
    const d: ToolDescriptor = {
      id,
      version: '1.0.0',
      description: id,
      inputSchema: true,
      effect,
      idempotency: effect === 'external' ? 'at-least-once' : 'idempotent',
      permission: `tool:${id}:call`,
    };
    const binding = {
      bindingId: 'b',
      toolId: id,
      toolVersion: '1.0.0',
      providerId: 'direct',
      providerVersion: '1.0.0',
      config: { function: 'run' },
      default: true,
    };
    await tools.register(
      d,
      [binding],
      { publisher: 'acme', source: 'test' },
      admin,
    );
    await tools.activate({ id, version: '1.0.0' }, admin);
  }

  const skills = new InMemorySkillRegistry(security, () => true, {
    store: l.store,
  });
  const skill = await skills.register(
    SKILL,
    { version: '1.0.0', publisher: 'acme' },
    admin,
  );
  await skills.activate({ id: skill.id, version: '1.0.0' }, admin);

  // A peer that does not deduplicate: asked twice, it has two tasks.
  let remoteState = 'running';
  const state = (): RemoteTaskState => ({
    remoteState,
    normalized: remoteState as TaskSnapshot['status'],
    observedAt: security.now(),
  });
  const peer: AgentCommunicationProvider = {
    id: 'peer',
    features: {
      protocol: 'fake',
      protocolVersion: '1',
      operations: ['delegate', 'getTask', 'cancel'],
      streaming: false,
      pushNotifications: false,
      durability: 'none',
    },
    supports: () => true,
    delegate: async (route) => {
      outside.push('peer.delegate');
      return { localTaskId: 'peer:1', remoteTaskId: 'r-1', route };
    },
    getTask: async () => state(),
    cancel: async () => {
      if (remoteState === 'cancelled')
        throw new AgentropyError('InvalidState', 'it has ended');
      outside.push('peer.cancel');
      remoteState = 'cancelled';
      return state();
    },
    send: () => Promise.reject(new Error('unused')),
    subscribe: () => {
      throw new Error('unused');
    },
  };
  const router = new DefaultCommunicationRouter();
  router.register(peer);

  const engine = new FakeWorkflowEngine();
  const start = engine.start.bind(engine);
  engine.start = (...args) => {
    outside.push('workflow');
    return start(...args);
  };

  /** A worker on this store. */
  const worker = () => {
    const executor = new DefaultToolExecutor({
      ...security,
      registry: tools,
      providers,
    });
    const app = createLocalApp({
      store: l.store,
      pdp,
      profiles: BUILTIN_PROFILES,
      tools: {
        registry: tools,
        providers,
        executor: over.executor?.(executor) ?? executor,
      },
      skills: { registry: skills },
      reasoning: {
        id: 'model',
        complete: async () => {
          outside.push('model');
          return {
            text: 'hello',
            usage: { inputTokens: 10, outputTokens: 5 },
            model: 'fake',
          };
        },
      },
      memory: {},
      workflow: engine,
      communication: { router, sync: { minMs: 0, maxMs: 0 } },
      limits: { poolSize: 1 },
      ...over.options,
      runtime: {
        onError: (e) => reported.push(e.code),
        ...over.options?.runtime,
      },
    });
    /** With optional selections, a failed look-up could cost the task its tools instead of failing (FIX-107). */
    const define = (id: string, h: Handle, required = true) =>
      app.define(
        {
          id,
          version: '1.0.0',
          displayName: id,
          profile: { id: 'generic', version: '1.0.0' },
          implementation: {
            providerId: 'native-ts',
            providerVersion: '1.0.0',
            artifact: { id, version: '1.0.0' },
          },
          capabilities: CAPABILITY_CATALOG.filter(
            (c) => c.kind === 'behavior',
          ).map((c) => ({ id: c.id, versionRange: '^1.0.0' })),
          tools: [
            { id: 'mail.send', versionRange: '^1.0.0', required },
            { id: 'crm.read', versionRange: '^1.0.0', required },
          ],
          skills: [{ id: skill.id, versionRange: '^1.0.0', required }],
          inputSchema: true,
          runtimeRequirements: { guarantees: [] },
          policyRef: { id: 'default', version: '1.0.0' },
          retryPolicy: {
            maxAttempts: over.maxAttempts ?? 1,
            backoff: { initialMs: 1, maxMs: 1, multiplier: 1 },
          },
        },
        {
          handle: (inv, ctx) =>
            h(inv, ctx, (operation, input, stepKey) =>
              ctx.capabilities.invoke(
                CAPABILITY_CATALOG.find((c) =>
                  c.operations.some((o) => o.name === operation),
                )!.id,
                operation,
                input,
                stepKey ? { stepKey } : {},
              ),
            ),
        },
      );
    define('agent', handle);
    define('child', async () => done('child'), false);
    return app;
  };
  const app = worker();
  const submit = async (
    caller: TrustedPrincipal = alice,
    budget?: { maxCostUnits: number },
    idempotencyKey = 'k',
  ) =>
    (
      await app.delegate(
        {
          target: { definition: { id: 'agent', version: '1.0.0' } },
          input: {},
          idempotencyKey,
          correlationId: 'c',
          ...(budget ? { budget } : {}),
        },
        caller,
      )
    ).taskId;
  const run = async (budget?: { maxCostUnits: number }) => {
    const taskId = await submit(alice, budget);
    await app.runUntilIdle();
    return app.getTask(taskId, alice);
  };
  return { app, worker, outside, reported, submit, run, skill: skill.id };
}

const child = { target: { definition: { id: 'child', version: '1.0.0' } } };
const remote = {
  target: { remote: { endpoint: 'https://peer.example', definitionId: 'x' } },
};
const start = async (call: Call, target: object) =>
  (await call<TaskHandle>('delegate', { ...target, input: {} }, 'd')).taskId;

/** Every built-in operation that has to do with the store: what comes before it, and the call. */
const operations: Record<
  string,
  {
    before?: (call: Call, app: LocalApp) => Promise<unknown>;
    call: (
      call: Call,
      before: never,
      ctx: AgentContext,
      skill: string,
    ) => Promise<unknown>;
  }
> = {
  'delegation.delegate': { call: (call) => start(call, child) },
  'delegation.getTask': {
    before: (call) => start(call, child),
    call: (call, taskId) => call('getTask', { taskId }),
  },
  'delegation.cancel': {
    before: (call) => start(call, child),
    call: (call, taskId) => call('cancel', { taskId }, 'c'),
  },
  'delegation.delegate to a peer': { call: (call) => start(call, remote) },
  'delegation.getTask of a peer': {
    before: (call) => start(call, remote),
    call: (call, taskId) => call('getTask', { taskId }),
  },
  'delegation.cancel at a peer': {
    before: (call) => start(call, remote),
    call: (call, taskId) => call('cancel', { taskId }, 'c'),
  },
  'notification.notify': {
    call: (call) =>
      call('notify', { severity: 'high', title: 't', body: 'b' }, 'n'),
  },
  'event-handling.subscribe': {
    call: (call) => call('subscribe', { source: 'market' }),
  },
  'event-handling.unsubscribe': {
    before: (call) =>
      call<{ subscription: string }>('subscribe', { source: 'market' }),
    call: (call, subscribed) => call('unsubscribe', subscribed),
  },
  'human-input.requestAction': {
    call: (call) =>
      call(
        'requestAction',
        {
          kind: 'approval',
          prompt: 'Pay?',
          inputSchema: true,
          assignees: { principalIds: ['alice'] },
          onExpiry: 'resume',
        },
        'r',
      ),
  },
  'conversation.briefing': {
    before: async (call, app) => {
      for (const key of ['a', 'b'])
        await call('notify', { severity: 'high', title: key, body: 'b' }, key);
      await app.relay.drain();
    },
    call: (call) => call('briefing', { sessionId: 's' }),
  },
  'tool-use.listTools': { call: (call) => call('listTools', {}) },
  'tool-use.call': {
    call: (call) => call('call', { toolId: 'mail.send', input: {} }, 'm'),
  },
  'tool-use.call of a read': {
    call: (call) => call('call', { toolId: 'crm.read', input: {} }, 'r'),
  },
  'reasoning.complete': {
    call: (call) =>
      call('complete', { prompt: 'hi', maxTokens: 60, tools: ['crm.read'] }),
  },
  'memory.remember': {
    call: async (call) => {
      // Whether an entry was replaced is not certain when the answer was lost.
      const { key } = await call<{ key: string }>('remember', {
        key: 'k',
        text: 'v',
      });
      return key;
    },
  },
  'memory.recall': {
    before: (call) => call('remember', { key: 'k', text: 'v' }),
    call: (call) => call('recall', {}),
  },
  'memory.forget': {
    before: (call) => call('remember', { key: 'k', text: 'v' }),
    // How many entries it were is not certain when the answer was lost.
    call: (call) => call('forget', { key: 'k' }).then(() => undefined),
  },
  'workflow.start': {
    call: (call) => call('start', { workflow: 'w' }, 'w'),
  },
  'progress.report': {
    call: (_call, _before, ctx) => ctx.progress.report({ message: 'half' }),
  },
  'skills.instructions': {
    call: async (_call, _before, ctx, skill) =>
      (await ctx.skills.instructions(skill)).length,
  },
  'skills.resource': {
    call: async (_call, _before, ctx, skill) =>
      (await ctx.skills.resource(skill, 'SKILL.md')).length,
  },
};

/** IDs and times differ from run to run. */
const plain = (value: unknown) =>
  JSON.parse(
    (JSON.stringify(value) ?? 'null')
      .replace(/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/g, 'ID')
      .replace(/[0-9a-f]{64}/g, 'HASH')
      .replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, 'TIME'),
  ) as unknown;

/** Runs a task that makes the call, with a fault in it, and tells all that there is to see afterwards. */
async function outcome(name: string, plan?: { at: number; fault: Fault }) {
  const l = line();
  const { before, call } = operations[name]!;
  let attempts = 0;
  let seen!: { count: number; audited: number[] };
  let usage: unknown;
  const s = await setup(async (_inv, ctx, invoke) => {
    attempts++;
    const prepared = await before?.(invoke, s.app);
    l.watch(plan);
    const result = await call(invoke, prepared as never, ctx, s.skill);
    seen = l.seen();
    // What the call has left in the usage record: how much is spent, and nothing reserved.
    usage = await l.inner.transaction((tx) => tx.get('usage', ctx.taskId));
    return done({ result: result ?? null });
  }, l);
  const task = await s.run({ maxCostUnits: 100 });
  const tasks = await l.inner.transaction((tx) =>
    tx.find<TaskRecord>('tasks', {}),
  );
  return {
    seen,
    reported: s.reported,
    end: plain({
      status: task.status,
      outcome: task.outcome ?? null,
      output: await s.app.getResult(task.taskId, alice).catch(() => null),
      attempts,
      outside: s.outside,
      rows: await l.rows(),
      omitted: tasks.flatMap((t) => t.value.snapshot.omitted),
      usage: (usage as { value?: unknown } | undefined)?.value ?? null,
    }),
  };
}

describe('an outage during a call of a handler (FIX-103)', () => {
  it.each(Object.keys(operations))(
    '%s: whichever transaction it hits, the call has the result and the effect of one call',
    async (name) => {
      const usual = await outcome(name);
      expect(usual.end).toMatchObject({
        status: 'completed',
        outcome: null,
        attempts: 1,
      });
      expect(usual.reported).toEqual([]);
      const { count, audited } = usual.seen;
      expect(count).toBeGreaterThan(0);
      const plans = [
        ...Array.from({ length: count }, (_, i) => i + 1).flatMap((at) => [
          { at, fault: 'refused' as const },
          { at, fault: 'unanswered' as const },
        ]),
        ...audited.map((at) => ({ at, fault: 'unaudited' as const })),
      ];
      const results = await Promise.all(
        plans.map(async (plan) => [plan, (await outcome(name, plan)).end]),
      );
      expect(results).toEqual(plans.map((plan) => [plan, usual.end]));
    },
  );

  it('lasts as long as the outage, and is reported once', async () => {
    const l = line();
    const s = await setup(async (_inv, _ctx, call) => {
      l.down();
      setTimeout(l.up, 1_200);
      await call('subscribe', { source: 'market' });
      return done();
    }, l);
    expect((await s.run()).status).toBe('completed');
    expect(s.reported).toEqual(['ProviderUnavailable']);
  });

  it.each([
    ['is closed', () => away({ kind: 'store', reason: 'closed' })],
    ['does not say that the failure is its own', () => away({})],
  ])('a store that %s is not waited for', async (_, failure) => {
    const l = line();
    let got = '';
    const s = await setup(async (_inv, _ctx, call) => {
      l.down(failure);
      got = await code(call('subscribe', { source: 'market' }));
      l.up();
      return done();
    }, l);
    expect((await s.run()).status).toBe('completed');
    expect(got).toBe('ProviderUnavailable');
  });

  it('a conflict that the store has given up on is not the end of the call either', async () => {
    const l = line();
    const s = await setup(async (_inv, _ctx, call) => {
      l.down(
        () =>
          new AgentropyError('StaleRevision', 'kept conflicting', {
            details: { kind: 'store', reason: 'serialization' },
          }),
      );
      setTimeout(l.up, 80);
      await call('subscribe', { source: 'market' });
      return done();
    }, l);
    expect((await s.run()).status).toBe('completed');
  });

  it('the handler hears at once when it is stopped, and why', async () => {
    const l = line();
    let got = '';
    const s = await setup(
      async (inv, _ctx, call) => {
        if (inv.attempt === 2) return done();
        l.down();
        got = await code(call('subscribe', { source: 'market' }));
        l.up();
        throw away();
      },
      l,
      { maxAttempts: 2, options: { limits: { maxActivationMs: 150 } } },
    );
    const taskId = await s.submit();
    await s.app.runUntilIdle();
    expect(got).toBe('Timeout');
    await sleep(5);
    await s.app.runUntilIdle();
    expect((await s.app.getTask(taskId, alice)).status).toBe('completed');
  });

  it('what has happened outside is recorded although the handler has been stopped: the next attempt does not repeat it', async () => {
    const l = line();
    const sent: unknown[] = [];
    const s = await setup(
      async (_inv, _ctx, call) => {
        const { output } = await call<{ output: unknown }>(
          'call',
          { toolId: 'mail.send', input: {} },
          'mail',
        );
        sent.push(output);
        return done();
      },
      l,
      {
        maxAttempts: 2,
        options: { limits: { maxActivationMs: 100, cancelGraceMs: 10 } },
        // The store goes away while the mail is being sent, for longer than the activation may take. It is back just
        // after the mail could not be recorded once more, so that the fence would come first.
        tool: () => {
          l.down();
          setTimeout(l.up, 400);
          return { messageId: 7 };
        },
      },
    );
    const taskId = await s.submit();
    await vi.waitFor(async () => {
      await s.app.runUntilIdle();
      expect((await s.app.getTask(taskId, alice)).status).toBe('completed');
    }, 5_000);
    expect(s.outside).toEqual(['tool']);
    expect(sent.at(-1)).toEqual({ messageId: 7 });
  });

  it('a worker that shuts down has it on record before another one goes on', async () => {
    const l = line();
    let starts = 0;
    const s = await setup(
      async (_inv, _ctx, call) => {
        await call('start', { workflow: 'w' }, 'w');
        return done();
      },
      l,
      {
        maxAttempts: 2,
        options: {
          workflow: {
            id: 'w',
            start: async () => {
              starts++;
              l.down();
              setTimeout(l.up, 400); // the next try to write it down is 750 ms from now
              return { runId: 'r', state: 'running' };
            },
            status: () => Promise.reject(new Error('unused')),
            onFinished: () => undefined,
          },
        },
      },
    );
    const next = s.worker();
    const taskId = await s.submit();
    await s.app.runtime.tick();
    await sleep(450);
    expect(await s.app.runtime.handOver()).toBe(1);
    await vi.waitFor(async () => {
      await next.runUntilIdle();
      expect((await next.getTask(taskId, alice)).status).toBe('completed');
    }, 5_000);
    expect(starts).toBe(1);
  });

  it('and gives a call that is under way a moment to end, but not more', async () => {
    let returns = true;
    const s = await setup(
      async (_inv, _ctx, call) => {
        await call('call', { toolId: 'mail.send', input: {} }, 'm');
        return done();
      },
      line(),
      {
        maxAttempts: 2,
        tool: () => (returns ? sleep(100) : new Promise(() => undefined)),
      },
    );
    const next = s.worker();
    const first = await s.submit();
    await s.app.runtime.tick();
    await vi.waitFor(() => expect(s.outside).toEqual(['tool']));
    expect(await s.app.runtime.handOver()).toBe(1);
    await vi.waitFor(async () => {
      await next.runUntilIdle();
      expect((await next.getTask(first, alice)).status).toBe('completed');
    }, 5_000);
    expect(s.outside).toEqual(['tool']);

    returns = false;
    await s.submit(alice, undefined, 'k2');
    await next.runtime.tick();
    await vi.waitFor(() => expect(s.outside).toEqual(['tool', 'tool']));
    const asked = performance.now();
    expect(await next.runtime.handOver()).toBe(1);
    expect(performance.now() - asked).toBeLessThan(3_000);
  });

  it('but starts none after that: a handler that goes on to its next step does not do it beside the next attempt', async () => {
    const mails: unknown[] = [];
    let refused = '';
    const s = await setup(
      async (inv, _ctx, call) => {
        for (const n of [1, 2, 3]) {
          const mail = call('call', { toolId: 'mail.send', input: n }, `m${n}`);
          const failure = await code(mail);
          if (failure !== 'no-error')
            refused = `${inv.attempt}.${n} ${failure}`;
        }
        return done();
      },
      line(),
      {
        maxAttempts: 2,
        tool: async (n) => {
          mails.push(n);
          await sleep(60);
        },
      },
    );
    const next = s.worker();
    const taskId = await s.submit();
    await s.app.runtime.tick();
    await vi.waitFor(() => expect(mails).toEqual([1]));
    expect(await s.app.runtime.handOver()).toBe(1);
    await next.runUntilIdle();
    expect((await next.getTask(taskId, alice)).status).toBe('completed');
    expect(mails).toEqual([1, 2, 3]);
    expect(refused).toBe('1.3 StaleRevision');
    expect(s.reported).toEqual([]); // the handler has seen them fail
  });

  it('nor does it wait for them longer than its leases last', async () => {
    const s = await setup(
      async (_inv, _ctx, call) => {
        await call('call', { toolId: 'mail.send', input: {} }, 'm');
        return done();
      },
      line(),
      {
        options: { limits: { leaseMs: 600, cancelGraceMs: 0 } },
        tool: () => new Promise(() => undefined),
      },
    );
    await s.submit();
    await s.app.runtime.tick();
    await vi.waitFor(() => expect(s.outside).toEqual(['tool']));
    const asked = performance.now();
    expect(await s.app.runtime.handOver()).toBe(1);
    expect(performance.now() - asked).toBeLessThan(500);
  });

  describe('when the store refuses the record of what has been done while it takes other writes', () => {
    beforeEach(() => vi.useFakeTimers({ toFake: ['performance'] }));
    afterEach(() => vi.useRealTimers());
    const refusing = () => {
      const l = line();
      const store: Store = {
        ...l.store,
        transaction: (fn) =>
          l.store.transaction((tx) =>
            fn({
              ...tx,
              insert: async (c, id, value) => {
                if (id.startsWith('effect:'))
                  throw new AgentropyError('Timeout', 'Too slow', {
                    details: { kind: 'store' },
                  });
                return tx.insert(c, id, value);
              },
            }),
          ),
      };
      return { ...l, store };
    };

    it.each([
      ['by its time limit', 'failed', 100],
      ['by a cancel', 'cancelled', 60_000],
    ])(
      'a task that is stopped %s ends all the same, a few seconds later',
      async (_name, end, maxActivationMs) => {
        const s = await setup(
          async (_inv, _ctx, call) => {
            await call('call', { toolId: 'mail.send', input: {} }, 'm');
            return done();
          },
          refusing(),
          {
            options: {
              limits: { poolSize: 1, maxActivationMs, cancelGraceMs: 10 },
            },
          },
        );
        const taskId = await s.submit();
        const status = async () => (await s.app.getTask(taskId, alice)).status;
        const stop = s.app.start(20, { heartbeatMs: 50 });
        await vi.waitFor(() => expect(s.outside).toEqual(['tool']));
        if (end === 'cancelled') await s.app.cancel(taskId, alice);
        await sleep(250);
        expect(await status()).toBe('running'); // what it has done comes first
        expect(s.reported).toEqual([]);
        vi.advanceTimersByTime(5_000);
        await vi.waitFor(async () => expect(await status()).toBe(end), 3_000);
        expect(s.reported).toEqual(['Timeout']);
        expect(s.outside).toEqual(['tool']);
        await stop();
      },
    );

    it('the handler gets the result, or for a child at a peer the error, and nothing is done again', async () => {
      const got: unknown[] = [];
      const errors: AgentropyError[] = [];
      const send = (call: Call, input: unknown = {}) =>
        call('call', { toolId: 'mail.send', input }, 'm');
      const s = await setup(
        async (_inv, _ctx, call) => {
          got.push(...(await Promise.all([send(call), send(call)])));
          got.push(await send(call), await code(send(call, 'another')));
          got.push(await code(start(call, remote)));
          return done();
        },
        refusing(),
        { options: { runtime: { onError: (e) => errors.push(e) } } },
      );
      const run = s.run();
      for (const what of [['tool'], ['tool', 'peer.delegate']]) {
        await vi.waitFor(() => expect(s.outside).toEqual(what));
        await sleep(20);
        vi.advanceTimersByTime(5_000);
      }
      const { status, taskId } = await run;
      expect(status).toBe('completed');
      const sent = { output: { sent: 1 } };
      expect(got).toEqual([sent, sent, sent, 'IdempotencyConflict', 'Timeout']);
      expect(s.outside).toEqual(['tool', 'peer.delegate']);
      // Whoever runs the worker can find what nothing in the store knows of.
      const kind = 'effect-record';
      expect(errors.map((e) => e.details)).toEqual([
        { kind, taskId, operation: 'tool-use.call', stepKey: 'm' },
        {
          kind,
          taskId,
          operation: 'delegation.delegate',
          stepKey: 'd',
          endpoint: 'https://peer.example',
          remoteTaskId: 'r-1',
        },
      ]);
    });
  });

  it('authority that is lost meanwhile does not let the call through', async () => {
    const l = line();
    const grants = new FakeGrants();
    let got = '';
    const s = await setup(
      async (_inv, _ctx, call) => {
        l.down();
        setTimeout(() => {
          grants.status.set('g-1', 'revoked');
          l.up();
        }, 120);
        got = await code(call('subscribe', { source: 'market' }));
        return done();
      },
      l,
      { options: { grants } },
    );
    await s.submit({ ...alice, delegatedAuthorityRef: 'g-1' });
    await s.app.runUntilIdle();
    expect(got).toBe('AuthorityExpired');
    expect(await l.rows()).not.toHaveProperty('subscriptions');
  });

  it('an outage while a peer’s task is read does not make it unknown', async () => {
    const l = line();
    let seen: TaskSnapshot | undefined;
    const s = await setup(async (_inv, _ctx, call) => {
      const taskId = await start(call, remote);
      l.down();
      setTimeout(l.up, 80);
      seen = await call<TaskSnapshot>('getTask', { taskId });
      return done();
    }, l);
    expect((await s.run()).status).toBe('completed');
    expect(seen).toMatchObject({ taskId: 'peer:1', authority: 'remote' });
  });

  it('many calls can wait at a time', async () => {
    const warned = vi.spyOn(process, 'emitWarning');
    const l = line();
    const s = await setup(async (_inv, _ctx, call) => {
      l.down();
      setTimeout(l.up, 80);
      await Promise.all(
        Array.from({ length: 40 }, (_, i) =>
          call('subscribe', { source: `s${i}` }),
        ),
      );
      return done();
    }, l);
    expect((await s.run()).status).toBe('completed');
    expect((await l.rows())['subscriptions']).toBe(40);
    await sleep(0);
    expect(warned).not.toHaveBeenCalled();
    warned.mockRestore();
  });
});

describe('a failure that is not an outage of the runtime’s store is the handler’s at once', () => {
  it('also when a tool, a model or a workflow engine uses a store that is away', async () => {
    const got: Record<string, string> = {};
    const s = await setup(
      async (_inv, _ctx, call) => {
        got['read'] = await code(
          call('call', { toolId: 'crm.read', input: {} }, 'r'),
        );
        got['effect'] = await code(
          call('call', { toolId: 'mail.send', input: {} }, 'm'),
        );
        got['model'] = await code(call('complete', { prompt: 'hi' }));
        got['engine'] = await code(call('start', { workflow: 'w' }, 'w'));
        return done();
      },
      line(),
      {
        tool: () => Promise.reject(away()),
        options: {
          reasoning: { id: 'm', complete: () => Promise.reject(away()) },
          workflow: {
            id: 'w',
            start: () => Promise.reject(away()),
            status: () => Promise.reject(away()),
            onFinished: () => undefined,
          },
        },
      },
    );
    expect((await s.run()).status).toBe('completed');
    expect(got).toEqual({
      read: 'ProviderUnavailable',
      effect: 'ProviderUnavailable',
      model: 'ProviderUnavailable',
      engine: 'ProviderUnavailable',
    });
    expect(s.outside).toEqual(['tool', 'tool']); // each was called once
  });

  it('an operation of the host’s own is not made twice: only the host knows what that would do', async () => {
    let paged = 0;
    let got = '';
    const s = await setup(
      async (_inv, _ctx, call) => {
        got = await code(call('notify', { severity: 'high' }, 'n'));
        return done();
      },
      line(),
      {
        options: {
          operations: {
            notify: async () => {
              paged++;
              throw away();
            },
          },
        },
      },
    );
    await s.run();
    expect([got, paged]).toEqual(['ProviderUnavailable', 1]);
  });

  it('nor does a tool executor of the host’s own hear a call twice', async () => {
    let got = '';
    let noted = false;
    const s = await setup(
      async (_inv, _ctx, call) => {
        got = await code(call('call', { toolId: 'mail.send', input: {} }, 'm'));
        return done();
      },
      line(),
      {
        // It takes a note in the runtime's store when the mail is out, and that is away by then.
        executor: (own) => ({
          invoke: async (...args) => {
            const output = await own.invoke(...args);
            if (noted) return output;
            noted = true;
            throw away();
          },
        }),
      },
    );
    await s.run();
    expect([got, s.outside]).toEqual(['ProviderUnavailable', ['tool']]);
  });
});

describe('a call nobody waits for (FIX-104)', () => {
  const unhandled = vi.fn();
  afterEach(() => {
    process.off('unhandledRejection', unhandled);
    unhandled.mockClear();
  });

  it('fails without ending the process', async () => {
    process.on('unhandledRejection', unhandled);
    const l = line();
    const s = await setup(async (_inv, ctx) => {
      // No input, no such operation, no such skill, and a store that is gone.
      void ctx.capabilities.invoke('delegation', 'delegate', {});
      void ctx.capabilities.invoke('delegation', 'nothing', {});
      void ctx.skills.instructions('nothing');
      l.down(() => away({ kind: 'store', reason: 'closed' }));
      setTimeout(l.up, 30);
      void ctx.progress.report({ message: 'half' });
      return done();
    }, l);
    expect((await s.run()).status).toBe('completed');
    await sleep(20);
    expect(unhandled).not.toHaveBeenCalled();
  });

  it('shows its failure to a handler that looks at it later', async () => {
    process.on('unhandledRejection', unhandled);
    const seen: string[] = [];
    const s = await setup(async (_inv, ctx) => {
      const early = [
        ctx.capabilities.invoke('delegation', 'nothing', {}),
        ctx.skills.instructions('nothing'),
      ];
      await sleep(20);
      for (const p of early) seen.push(await code(p));
      return done();
    });
    expect((await s.run()).status).toBe('completed');
    expect(seen).toEqual(['UnsupportedOperation', 'CapabilityNotDeclared']);
    expect(unhandled).not.toHaveBeenCalled();
    expect(s.reported).toEqual([]); // the handler has seen to it
  });

  /** A host's own, with more to it than the runtime knows. */
  class HostSkills implements SkillAccess {
    readonly #name = 'mine';
    readonly tag = 'host';
    list = () => [];
    async instructions(): Promise<never> {
      throw new AgentropyError('NotFound', this.#name);
    }
    resource = () => this.instructions();
    own = () => this.#name;
  }
  it.each([
    ['of an app without a skill registry', undefined, 'CapabilityNotDeclared'],
    ['of the host’s own', new HostSkills(), 'NotFound'],
    ['of the host’s own, frozen', Object.freeze(new HostSkills()), 'NotFound'],
  ])('that goes for skills %s, too', async (_name, own, expected) => {
    process.on('unhandledRejection', unhandled);
    const seen: unknown[] = [];
    const h = harness(own ? { runtime: { skills: () => own } } : {});
    h.define('a', {
      handle: async (_inv, ctx) => {
        const early = [
          ctx.skills.instructions('x'),
          ctx.skills.resource('x', 'y'),
          { ...ctx.skills }.resource('x', 'y'),
        ];
        seen.push(ctx.skills.list());
        const { skills } = ctx;
        if (skills instanceof HostSkills)
          seen.push(skills.own(), skills.tag, 'tag' in skills);
        await sleep(20);
        for (const p of early) seen.push(await code(p));
        return done();
      },
    });
    await h.delegate((await h.instance('a')).id, {}, 'k');
    await h.runtime.runUntilIdle();
    expect(seen).toEqual([
      [],
      ...(own ? ['mine', 'host', true] : []),
      expected,
      expected,
      expected,
    ]);
    expect(unhandled).not.toHaveBeenCalled();
  });

  it('is reported when it fails after the handler has returned', async () => {
    const l = line();
    let fail = () => {};
    const s = await setup(
      async (_inv, _ctx, call) => {
        void call('call', { toolId: 'mail.send', input: {} }, 'm');
        await sleep(20);
        return done();
      },
      l,
      {
        tool: () =>
          new Promise((_, reject) => {
            fail = () => reject(new AgentropyError('QuotaExceeded', 'full'));
          }),
      },
    );
    expect((await s.run()).status).toBe('completed');
    expect(s.reported).toEqual([]);
    fail();
    await sleep(5);
    expect(s.reported).toEqual(['QuotaExceeded']);
  });
});

/** Kept in step with the catalog: an operation added to it has to survive an outage, too. */
it('every operation of the built-in provider is covered', () => {
  const without = [
    'conversation.reply',
    'session-context.get',
    'session-context.put',
    'scheduling.nextOccurrence',
    'reasoning.plan',
    'workflow.status',
  ]; // not offered by the runtime, or without a use for the store
  const covered = new Set(
    Object.keys(operations).map((name) => name.split(' ')[0]),
  );
  expect(
    CAPABILITY_CATALOG.flatMap((c) =>
      c.operations.map((o) => `${c.id}.${o.name}`),
    ).filter((name) => !covered.has(name)),
  ).toEqual(without);
});

describe('the time a worker is without its store', () => {
  it('counts once, however its requests overlap; that of a heartbeat before it has failed', async () => {
    vi.useFakeTimers({ toFake: ['performance'] });
    try {
      const downtime = new Downtime();
      const pass = (ms: number) => void vi.advanceTimersByTime(ms);
      /** Makes a request, and returns what ends it. */
      const ask = (heartbeat = false) => {
        let end!: (err?: Error) => void;
        const answer = new Promise<void>((resolve, reject) => {
          end = (err) => (err ? reject(err) : resolve());
        });
        const asked = downtime.of(() => answer, heartbeat).catch(() => {});
        return (err?: Error) => {
          end(err);
          return asked;
        };
      };
      const [one, two] = [ask(), ask()];
      pass(100);
      expect(downtime.ms).toBe(0); // a slow one, so far
      await one(away());
      pass(100);
      expect(downtime.ms).toBe(200);
      await ask()();
      pass(50);
      await two(away());
      pass(50);
      expect(downtime.ms).toBe(300);
      await ask()();
      pass(1_000);
      expect(downtime.ms).toBe(300);

      const beat = ask(true);
      pass(100);
      expect(downtime.ms).toBe(400);
      await ask()();
      pass(100);
      expect(downtime.ms).toBe(500); // the heartbeat has no answer yet: the store may have gone since that one
      await beat(away());
      expect(downtime.ms).toBe(500);
      await ask()(new AgentropyError('AuditCommitUnavailable', 'refused'));
      pass(1_000);
      expect(downtime.ms).toBe(500); // a refusal is an answer
    } finally {
      vi.useRealTimers();
    }
  });

  it('counts while requests hang, so that the limit of an activation does not run out before they fail', async () => {
    const l = line();
    let silence: Promise<void> | undefined;
    const store: Store = {
      ...l.store,
      transaction: async (fn) => {
        if (!silence) return l.store.transaction(fn);
        await silence;
        throw away();
      },
    };
    const attempts: number[] = [];
    const s = await setup(
      async (inv, _ctx, call) => {
        attempts.push(inv.attempt);
        silence = sleep(700).then(() => void (silence = undefined));
        await call('subscribe', { source: 'market' });
        return done();
      },
      { ...l, store },
      {
        maxAttempts: 2,
        options: { limits: { maxActivationMs: 400, cancelGraceMs: 2_000 } },
      },
    );
    const taskId = await s.submit();
    const stop = s.app.start(20, { heartbeatMs: 50 });
    await vi.waitFor(
      async () =>
        expect((await s.app.getTask(taskId, alice)).status).toBe('completed'),
      8_000,
    );
    expect(attempts).toEqual([1]);
    await stop();
  });

  it('ends when the store hands out the next activation, without a heartbeat in between', async () => {
    const l = line();
    let ran = 0;
    const s = await setup(
      async (inv, ctx) => {
        if (inv.activation === 1) {
          l.down();
          await s.app.runtime.renewLeases().catch(() => undefined);
          l.up();
          const at = new Date().toISOString();
          return {
            kind: 'waiting',
            wakeup: { anyOf: [{ kind: 'timer', at }] },
            checkpoint: {},
          };
        }
        const started = performance.now();
        await new Promise((r) => {
          ctx.signal.addEventListener('abort', r);
          setTimeout(r, 1_000);
        });
        ran = performance.now() - started;
        return done();
      },
      l,
      { options: { limits: { maxActivationMs: 100 } } },
    );
    await s.run();
    expect(ran).toBeGreaterThan(90);
    expect(ran).toBeLessThan(500);
  });
});
