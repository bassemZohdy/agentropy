// FEAT-028.8: container host — health and readiness answers, default-deny sample policy, no error details on the
// unauthenticated port. The handler is called directly (the suite runs without sockets).
import {
  BUILTIN_PROFILES,
  type AgentDefinition,
  type TrustedPrincipal,
} from '@agentropy/core';
import {
  a2aPushToken,
  createA2AHttpHandler,
  createA2AServer,
  createLocalApp,
  localAppTarget,
} from '@agentropy/runtime';
import { SqliteStore } from '@agentropy/store-sqlite';
import {
  createServer,
  get,
  request,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Readable } from 'node:stream';
import { allowNetwork } from '@agentropy/testkit';
import { describe, expect, it, vi } from 'vitest';
import {
  AllowListPolicy,
  a2aPeers,
  a2aEndpoint,
  a2aWebhooks,
  bearerTokens,
  defineAgents,
  healthHandler,
  hostRequestListener,
  schedulerStalled,
  tokenPrincipals,
  isMainModule,
  main,
  parseHostEnv,
  shutdownHost,
  startCompaction,
  telemetryFromEnv,
  webhookSealer,
} from '../src/host.js';

function call(
  handler: ReturnType<typeof healthHandler>,
  method: string,
  url: string,
) {
  return new Promise<{ status: number; body: unknown }>((resolve) => {
    let status = 0;
    const res = {
      writeHead: (s: number) => {
        status = s;
        return res;
      },
      end: (body: string) => resolve({ status, body: JSON.parse(body) }),
    } as unknown as ServerResponse;
    void handler({ method, url } as IncomingMessage, res);
  });
}

describe('container host (M3-08)', () => {
  it('answers liveness and readiness, and refuses readiness while shutting down or without a store', async () => {
    const store = new SqliteStore({ path: ':memory:' });
    const app = createLocalApp({
      store,
      pdp: new AllowListPolicy(''),
      profiles: BUILTIN_PROFILES,
    });
    const state = { shuttingDown: false };
    const h = healthHandler(app, state);
    expect(await call(h, 'GET', '/healthz')).toEqual({
      status: 200,
      body: { status: 'ok' },
    });
    expect((await call(h, 'GET', '/readyz')).status).toBe(200);
    expect((await call(h, 'POST', '/readyz')).status).toBe(405);
    expect((await call(h, 'GET', '/metrics')).status).toBe(404);
    state.shuttingDown = true;
    expect((await call(h, 'GET', '/readyz')).status).toBe(503);
    state.shuttingDown = false;
    await store.close();
    expect(await call(h, 'GET', '/readyz')).toEqual({
      status: 503,
      body: { status: 'store-unavailable' },
    });
  });

  it('A2A endpoint: off without tokens; bearer tokens map to principals of one tenant; the card names the endpoint', async () => {
    const app = createLocalApp({
      store: new SqliteStore({ path: ':memory:' }),
      pdp: new AllowListPolicy('agent:create,agent:share'),
      profiles: BUILTIN_PROFILES,
    });
    defineAgents(app);
    expect(await a2aEndpoint(app, {})).toBeUndefined();
    const auth = bearerTokens(' s3cret=peer-a, other=peer-b ', 'acme');
    const req = (authorization?: string) =>
      ({ headers: authorization ? { authorization } : {} }) as IncomingMessage;
    expect(await auth(req('Bearer s3cret'))).toEqual({
      id: 'peer-a',
      type: 'user',
      tenantId: 'acme',
    });
    expect(await auth(req('Bearer other'))).toMatchObject({ id: 'peer-b' });
    expect(await auth(req('Bearer wrong'))).toBeUndefined();
    expect(await auth(req('s3cret'))).toBeUndefined();
    expect(await auth(req())).toBeUndefined();
    expect(() => bearerTokens('no-principal', 't')).toThrow(
      /token=principalId/,
    );

    const a2a = (await a2aEndpoint(app, {
      AGENTROPY_A2A_TOKENS: 's3cret=peer-a',
      AGENTROPY_PUBLIC_URL: 'https://agents.example',
    }))!;
    const card = await new Promise<{ status: number; body: unknown }>(
      (resolve) => {
        let status = 0;
        const res = {
          writeHead: (s: number) => {
            status = s;
            return res;
          },
          end: (body: string) => resolve({ status, body: JSON.parse(body) }),
        } as unknown as ServerResponse;
        void a2a.handle(
          {
            method: 'GET',
            url: '/.well-known/agent-card.json',
            headers: {},
          } as IncomingMessage,
          res,
        );
      },
    );
    expect(card.status).toBe(200);
    expect(card.body).toMatchObject({
      name: 'Echo',
      supportedInterfaces: [{ url: 'https://agents.example/a2a' }],
      security: [{ bearer: [] }],
    });
    // Paths it does not serve fall through to the health handler.
    expect(
      await a2a.handle(
        { method: 'GET', url: '/healthz', headers: {} } as IncomingMessage,
        {} as ServerResponse,
      ),
    ).toBe(false);
  });

  it('the sample policy denies everything not explicitly allowed', async () => {
    const alice: TrustedPrincipal = { id: 'a', type: 'user', tenantId: 't' };
    const closed = createLocalApp({
      store: new SqliteStore({ path: ':memory:' }),
      pdp: new AllowListPolicy('agent:create'),
      profiles: BUILTIN_PROFILES,
    });
    defineAgents(closed);
    const inst = await closed.createInstance(
      {
        definition: { id: 'echo', version: '1.0.0' },
        ownerId: 'a',
        idempotencyKey: 'i',
      },
      alice,
    );
    const denied = await closed
      .delegate(
        {
          target: { instanceId: inst.id },
          input: {},
          idempotencyKey: 'k',
          correlationId: 'c',
        },
        alice,
      )
      .catch((e: { code: string }) => e.code);
    expect(denied).toBe('PermissionDenied');
    expect(
      await new AllowListPolicy(' delegation:delegate , task:dispatch').decide({
        principal: alice,
        action: 'task:dispatch',
        resource: { type: 'task', id: 'x', tenantId: 't' },
      }),
    ).toEqual({ effect: 'allow' });
  });

  it('readiness drops when the scheduler loop is stalled or keeps failing', async () => {
    const app = createLocalApp({
      store: new SqliteStore({ path: ':memory:' }),
      pdp: new AllowListPolicy(''),
      profiles: BUILTIN_PROFILES,
    });
    const base = { running: true, consecutiveFailures: 0, intervalMs: 250 };
    const t0 = Date.parse('2026-11-06T00:00:00Z');
    expect(schedulerStalled({ ...base, running: false }, t0)).toBe(false);
    expect(
      schedulerStalled(
        {
          ...base,
          startedAt: '2026-11-06T00:00:00Z',
          lastTickAt: '2026-11-06T00:00:00Z',
        },
        t0 + 10_000,
      ),
    ).toBe(false);
    expect(
      schedulerStalled(
        {
          ...base,
          startedAt: '2026-11-06T00:00:00Z',
          lastTickAt: '2026-11-06T00:00:00Z',
        },
        t0 + 31_000,
      ),
    ).toBe(true);
    expect(
      schedulerStalled(
        { ...base, consecutiveFailures: 3, lastTickAt: '2026-11-06T00:00:00Z' },
        t0,
      ),
    ).toBe(true);
    // An app whose loop never started is ready: only a started loop can be stalled.
    expect(
      (
        await call(
          healthHandler(app, { shuttingDown: false }),
          'GET',
          '/readyz',
        )
      ).status,
    ).toBe(200);
  });

  it('shutdown cuts open streams, stops the scheduler, then closes the store, and is safe twice', async () => {
    const store = new SqliteStore({ path: ':memory:' });
    const app = createLocalApp({
      store,
      pdp: new AllowListPolicy(''),
      profiles: BUILTIN_PROFILES,
    });
    const order: string[] = [];
    const server = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(': open\n\n'); // a stream that never ends by itself
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as AddressInfo).port;
    const release = allowNetwork([`127.0.0.1:${port}`]);
    const cut = new Promise<void>((resolve) => {
      get(`http://127.0.0.1:${port}/`, (res) => {
        res.on('data', () => undefined);
        res.on('close', () => {
          order.push('stream cut');
          resolve();
        });
      }).on('error', () => undefined);
    });
    await vi.waitFor(() =>
      expect(server.listening && order.length === 0).toBe(true),
    );
    await new Promise((r) => setTimeout(r, 50)); // the request reached the server
    const state = { shuttingDown: false };
    const stop = vi.fn(async () => {
      order.push('scheduler stopped');
    });
    const close = store.close.bind(store);
    store.close = async () => {
      order.push('store closed');
      return close();
    };
    await shutdownHost({ state, server, stop, app });
    await cut;
    await shutdownHost({ state, server, stop, app }); // second call is a no-op
    release();
    expect(state.shuttingDown).toBe(true);
    expect(server.listening).toBe(false);
    expect(stop).toHaveBeenCalledTimes(1);
    expect(order).toContain('stream cut');
    expect(order.filter((x) => x !== 'stream cut')).toEqual([
      'scheduler stopped',
      'store closed',
    ]);
  });

  it('FEAT-072: an execution still running at the drain bound is aborted, its lease expired, and shutdown completes', async () => {
    const path = join(
      mkdtempSync(join(tmpdir(), 'agentropy-drain-')),
      'host.db',
    );
    const store = new SqliteStore({ path });
    const alice: TrustedPrincipal = { id: 'a', type: 'user', tenantId: 't' };
    const policy = () =>
      new AllowListPolicy(
        'agent:create,delegation:delegate,task:dispatch,capability:notification:use',
      );
    const definition: AgentDefinition = {
      id: 'stuck',
      version: '1.0.0',
      displayName: 'stuck',
      profile: { id: 'task', version: '1.0.0' },
      implementation: {
        providerId: 'native-ts',
        providerVersion: '1.0.0',
        artifact: { id: 'stuck', version: '1.0.0' },
      },
      inputSchema: true,
      runtimeRequirements: { guarantees: [] },
      policyRef: { id: 'default', version: '1.0.0' },
    };
    const app = createLocalApp({
      store,
      pdp: policy(),
      profiles: BUILTIN_PROFILES,
      runtime: { workerId: 'pod-1' },
    });
    let aborted = false;
    app.define(definition, {
      // Never returns, whatever the signal says: the pod would be killed while it still runs.
      handle: (_inv, ctx) =>
        new Promise(() => {
          ctx.signal.addEventListener('abort', () => (aborted = true));
        }),
    });
    const inst = await app.createInstance(
      {
        definition: { id: 'stuck', version: '1.0.0' },
        ownerId: 'a',
        idempotencyKey: 'i',
      },
      alice,
    );
    const handle = await app.delegate(
      {
        target: { instanceId: inst.id },
        input: {},
        idempotencyKey: 'k',
        correlationId: 'k',
      },
      alice,
    );
    const stop = app.start(5);
    const running = () =>
      store.transaction((tx) =>
        tx.find<{ state: string; leaseExpiresAt?: string }>('executions', {
          where: { state: 'running' },
        }),
      );
    await vi.waitFor(async () => expect(await running()).toHaveLength(1));

    const state = { shuttingDown: false };
    const server = createServer();
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const began = Date.now();
    await shutdownHost({ state, server, stop, app, drainMs: 60 });
    expect(Date.now() - began).toBeLessThan(5_000);
    expect(aborted).toBe(true);

    // The execution is still the pool's on paper, but its lease ran out at once, so another replica takes it over.
    const other = new SqliteStore({ path });
    const [exec] = await other.transaction((tx) =>
      tx.find<{ state: string; leaseExpiresAt: string }>('executions', {}),
    );
    expect(exec!.value.state).toBe('running');
    expect(Date.parse(exec!.value.leaseExpiresAt)).toBeLessThanOrEqual(
      Date.now(),
    );
    const replica = createLocalApp({
      store: other,
      pdp: policy(),
      profiles: BUILTIN_PROFILES,
      runtime: { workerId: 'pod-2' },
    });
    replica.define(definition, {
      handle: async () => ({ kind: 'completed', output: 'resumed' }),
    });
    await replica.runUntilIdle();
    expect(await replica.getResult(handle.taskId, alice)).toBe('resumed');
    await other.close();
  });

  it('A2A peers see and cancel only their own tasks; they are not tenant-wide services (TASK-035.1)', async () => {
    const app = createLocalApp({
      store: new SqliteStore({
        path: join(mkdtempSync(join(tmpdir(), 'agentropy-host-')), 'host.db'),
      }),
      pdp: new AllowListPolicy(
        'agent:create,agent:share,delegation:delegate,delegation:cancel,task:dispatch,capability:notification:use',
      ),
      profiles: BUILTIN_PROFILES,
    });
    defineAgents(app);
    const spec = 'tok-a=peer-a,tok-b=peer-b';
    expect(tokenPrincipals(spec)).toEqual(['peer-a', 'peer-b']);
    const a2a = (await a2aEndpoint(app, {
      AGENTROPY_A2A_TOKENS: spec,
      AGENTROPY_TENANT: 'acme',
    }))!;
    const rpc = async (token: string, method: string, params: unknown) => {
      const req = Object.assign(
        Readable.from([
          Buffer.from(
            JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
          ),
        ]),
        {
          method: 'POST',
          url: '/a2a',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${token}`,
          },
        },
      ) as unknown as IncomingMessage;
      return new Promise<{
        result?: { task?: { id: string }; id?: string; tasks?: unknown[] };
        error?: { code: number };
      }>((resolve) => {
        const res = {
          writeHead: () => res,
          end: (body: string) => resolve(JSON.parse(body)),
        } as unknown as ServerResponse;
        void a2a.handle(req, res);
      });
    };
    const sent = await rpc('tok-a', 'SendMessage', {
      message: { role: 'ROLE_USER', messageId: 'm-1', parts: [{ text: 'hi' }] },
    });
    const taskId = sent.result!.task!.id;
    expect((await rpc('tok-a', 'GetTask', { id: taskId })).result?.id).toBe(
      taskId,
    );
    // Another peer in the same tenant: the task does not exist for it, and neither can it cancel it.
    expect((await rpc('tok-b', 'GetTask', { id: taskId })).error?.code).toBe(
      -32001,
    );
    expect((await rpc('tok-b', 'CancelTask', { id: taskId })).error?.code).toBe(
      -32001,
    );
    expect((await rpc('tok-b', 'ListTasks', {})).result?.tasks).toEqual([]);
    expect((await rpc('tok-a', 'ListTasks', {})).result?.tasks).toHaveLength(1);
  });

  it('exports spans and metrics to an OTLP/HTTP collector when AGENTROPY_OTLP_ENDPOINT is set, and loads nothing without it (FEAT-037.3)', async () => {
    const off = await telemetryFromEnv({}, async () => {
      throw new Error('must not load');
    });
    expect(off.telemetry).toBeUndefined();

    const received: { path: string; body: string }[] = [];
    const collector = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        received.push({
          path: req.url ?? '',
          body: Buffer.concat(chunks).toString('utf8'),
        });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{}');
      });
    });
    await new Promise<void>((r) => collector.listen(0, '127.0.0.1', r));
    const port = (collector.address() as AddressInfo).port;
    const release = allowNetwork([`127.0.0.1:${port}`]);
    const on = await telemetryFromEnv({
      AGENTROPY_OTLP_ENDPOINT: `http://127.0.0.1:${port}/`,
      AGENTROPY_SERVICE_NAME: 'host-under-test',
      HOSTNAME: 'pod-9',
    });
    const span = on.telemetry!.startSpan('agentropy.test.span');
    span.end();
    on.telemetry!.count('agentropy.test.counter', 3, { kind: 'probe' });
    await on.shutdown(); // flushes both exporters
    release();
    await new Promise((r) => collector.close(r));
    const traces = received.find((r) => r.path === '/v1/traces');
    const meters = received.find((r) => r.path === '/v1/metrics');
    expect(traces?.body).toContain('agentropy.test.span');
    expect(traces?.body).toContain('host-under-test');
    expect(traces?.body).toContain('pod-9');
    expect(meters?.body).toContain('agentropy.test.counter');
  });

  it('/readyz reports rows a failing outbox consumer holds back as a detail, and stays ready', async () => {
    const app = createLocalApp({
      store: new SqliteStore({
        path: join(mkdtempSync(join(tmpdir(), 'agentropy-host-')), 'host.db'),
      }),
      pdp: new AllowListPolicy(
        'agent:create,agent:share,delegation:delegate,task:dispatch,capability:notification:use',
      ),
      profiles: BUILTIN_PROFILES,
    });
    defineAgents(app);
    const alice: TrustedPrincipal = { id: 'a', type: 'user', tenantId: 't' };
    const inst = await app.createInstance(
      {
        definition: { id: 'echo', version: '1.0.0' },
        ownerId: 'a',
        idempotencyKey: 'i',
      },
      alice,
    );
    await app.delegate(
      {
        target: { instanceId: inst.id },
        input: {},
        idempotencyKey: 'k',
        correlationId: 'c',
      },
      alice,
    );
    const h = healthHandler(app, { shuttingDown: false });
    expect(await call(h, 'GET', '/readyz')).toEqual({
      status: 200,
      body: { status: 'ready' },
    });
    app.relay.register({
      id: 'broken',
      handle: async () => {
        throw new Error('down');
      },
    });
    for (let i = 0; i < 5; i++) await app.relay.drain();
    expect(await call(h, 'GET', '/readyz')).toEqual({
      status: 200,
      body: { status: 'ready', outboxStuck: 1 },
    });
  });

  it('FEAT-075: /readyz reports auditStuck while the audit sink refuses, and stays ready', async () => {
    let refusing = true;
    const app = createLocalApp({
      store: new SqliteStore({
        path: join(mkdtempSync(join(tmpdir(), 'agentropy-host-')), 'host.db'),
      }),
      pdp: new AllowListPolicy(
        'agent:create,delegation:delegate,task:dispatch,capability:notification:use',
      ),
      profiles: BUILTIN_PROFILES,
      audit: {
        record: async () => {
          if (refusing) throw new Error('sink down');
        },
      },
    });
    defineAgents(app);
    const alice: TrustedPrincipal = { id: 'a', type: 'user', tenantId: 't' };
    const inst = await app.createInstance(
      {
        definition: { id: 'echo', version: '1.0.0' },
        ownerId: 'a',
        idempotencyKey: 'i',
      },
      alice,
    );
    await app.delegate(
      {
        target: { instanceId: inst.id },
        input: {},
        idempotencyKey: 'k',
        correlationId: 'c',
      },
      alice,
    );
    const h = healthHandler(app, { shuttingDown: false });
    expect((await call(h, 'GET', '/readyz')).body).toEqual({ status: 'ready' });
    for (let i = 0; i < 5; i++) await app.auditForwarder!.drain();
    expect(await call(h, 'GET', '/readyz')).toEqual({
      status: 200,
      body: { status: 'ready', auditStuck: 1 },
    });
    refusing = false;
    await app.auditForwarder!.drain();
    expect((await call(h, 'GET', '/readyz')).body).toEqual({ status: 'ready' });
  });

  it('a request whose handler rejects is answered 500 and never becomes an unhandled rejection (FIX-049)', async () => {
    const answer = (headersSent: boolean) => {
      const seen: { status?: number; body?: string; destroyed?: boolean } = {};
      const res = {
        headersSent,
        writeHead: (status: number) => {
          seen.status = status;
          return res;
        },
        end: (body?: string) => {
          if (body !== undefined) seen.body = body;
        },
        destroy: () => {
          seen.destroyed = true;
        },
      } as unknown as ServerResponse;
      return { res, seen };
    };
    const req = { method: 'GET', url: '/a2a' } as IncomingMessage;
    const logged: string[] = [];
    const error = vi.spyOn(console, 'error').mockImplementation((line) => {
      logged.push(String(line));
    });
    try {
      const failing = {
        handle: async () => {
          throw new Error('secret detail');
        },
        openStreams: () => 0,
      };
      const health = vi.fn(async () => undefined);
      const listener = hostRequestListener(failing, health);
      const fresh = answer(false);
      await listener(req, fresh.res);
      expect(fresh.seen.status).toBe(500);
      expect(fresh.seen.body).toBe('{"error":"internal error"}');
      // A response that already started cannot be answered again: its connection is cut.
      const started = answer(true);
      await listener(req, started.res);
      expect(started.seen.status).toBeUndefined();
      expect(started.seen.destroyed).toBe(true);
      expect(health).not.toHaveBeenCalled();
      // One line per failure, without the error's message.
      expect(logged).toHaveLength(2);
      expect(logged.join()).not.toContain('secret detail');
      expect(JSON.parse(logged[0]!)).toMatchObject({
        level: 'error',
        event: 'http.request',
      });
      // A handler that does not serve the path leaves it to the health handler; one that does ends there.
      const passing = hostRequestListener(
        { handle: async () => false, openStreams: () => 0 },
        health,
      );
      await passing(req, answer(false).res);
      expect(health).toHaveBeenCalledTimes(1);
      const served = hostRequestListener(
        { handle: async () => true, openStreams: () => 0 },
        health,
      );
      await served(req, answer(false).res);
      await hostRequestListener(undefined, health)(req, answer(false).res);
      expect(health).toHaveBeenCalledTimes(2);
    } finally {
      error.mockRestore();
    }
  });
});

/** What the provider needs of `fetch`, over a plain socket: the offline guard keeps the global one blocked. */
const httpFetch: NonNullable<Parameters<typeof a2aPeers>[2]> = (url, init) =>
  new Promise((done, fail) => {
    const req = request(
      url,
      { method: init.method, headers: init.headers },
      (res) => {
        let text = '';
        res.setEncoding('utf8').on('data', (c: string) => (text += c));
        res.on('end', () =>
          done({
            status: res.statusCode ?? 0,
            json: async () => JSON.parse(text) as unknown,
          }),
        );
      },
    );
    req.on('error', fail);
    req.end(init.body);
  });

describe('A2A peers of the host (FEAT-111)', () => {
  const SECRET = 'a-shared-secret-of-at-least-32-bytes';
  const ok = {
    AGENTROPY_A2A_PEERS: 'https://b.example=t1, https://c.example:8443/=t=2',
    AGENTROPY_A2A_PUSH_SECRET: SECRET,
    AGENTROPY_PUBLIC_URL: 'https://a.example',
  };
  const pdp = new AllowListPolicy('');

  it('is off without peers, and refuses settings that are not valid without repeating them', async () => {
    expect(a2aPeers({}, pdp)).toBeUndefined();
    expect(a2aPeers({ AGENTROPY_A2A_PEERS: ' , ' }, pdp)).toBeUndefined();
    expect(a2aPeers(ok, pdp)?.receiver).toBeDefined();
    expect(
      a2aPeers({ AGENTROPY_A2A_PEERS: ok.AGENTROPY_A2A_PEERS }, pdp)?.receiver,
    ).toBeUndefined();
    const bad: Record<string, string | undefined>[] = [
      ...[
        'https://b.example', // no token
        'https://b.example=',
        'https://b.example=hush hush',
        'b.example=hush',
        'ftp://b.example=hush',
        'https://b.example/a2a=hush',
        'https://u:p@b.example=hush',
        'https://b.example?x=hush',
        'https://b.example=hush,https://B.example:443=hush2',
        '=hush',
      ].map((peers) => ({ ...ok, AGENTROPY_A2A_PEERS: peers })),
      { ...ok, AGENTROPY_A2A_PEERS: undefined },
      { ...ok, AGENTROPY_PUBLIC_URL: undefined },
      { ...ok, AGENTROPY_PUBLIC_URL: 'a.example' },
      { ...ok, AGENTROPY_A2A_PUSH_SECRET: 'hush' },
    ];
    for (const env of bad) {
      let refused: unknown;
      try {
        a2aPeers(env, pdp);
      } catch (err) {
        refused = err;
      }
      expect(refused, JSON.stringify(env)).toMatchObject({
        code: 'InvalidConfiguration',
      });
      expect(String(refused)).not.toContain('hush');
      // Checked with the other settings, before a store is opened.
      await expect(
        main({ ...env, AGENTROPY_DB: '/nonexistent/x.db' }),
      ).rejects.toMatchObject({ code: 'InvalidConfiguration' });
    }
  });

  it('gives each peer its own token, and calls no other origin', async () => {
    const calls: [string, string | undefined][] = [];
    const caller: TrustedPrincipal = { id: 'u', type: 'user', tenantId: 't' };
    const ask = async (
      endpoint: string,
      allow = 'communication:delegate',
    ): Promise<string> => {
      const { router } = a2aPeers(
        { AGENTROPY_A2A_PEERS: ok.AGENTROPY_A2A_PEERS },
        new AllowListPolicy(allow),
        async (url, init) => {
          calls.push([url, init.headers.authorization]);
          return { status: 500, json: async () => ({}) };
        },
      )!.communication;
      const target = { definitionId: 'x', tenantId: 't', endpoint };
      const ctx = { caller, correlationId: 'c' };
      try {
        const route = await router.selectRoute(target, 'delegate', ctx);
        await router
          .provider(route)
          .getTask({ localTaskId: 'a2a:r', route, remoteTaskId: 'r' }, ctx);
        return 'answered';
      } catch (err) {
        return (err as { code: string }).code;
      }
    };
    expect(await ask('https://b.example/a2a')).toBe('RemoteUnavailable');
    expect(await ask('https://c.example:8443/a2a')).toBe('RemoteUnavailable');
    for (const other of [
      'http://b.example/a2a', // listed with https
      'https://b.example:444/a2a',
      'https://evil.example/a2a',
    ])
      expect(await ask(other)).toBe('PermissionDenied');
    // The policy decides about a peer that is listed, too.
    expect(await ask('https://b.example/a2a', '')).toBe('PermissionDenied');
    expect(calls).toEqual([
      ['https://b.example/a2a', 'Bearer t1'],
      ['https://c.example:8443/a2a', 'Bearer t=2'],
    ]);
  });

  it('a push notification of the peer brings the result of a delegated task, over HTTP', async () => {
    const open = async (
      serve: (req: IncomingMessage, res: ServerResponse) => unknown,
    ) => {
      const server = createServer((req, res) => void serve(req, res));
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
      const { port } = server.address() as AddressInfo;
      const block = allowNetwork([`127.0.0.1:${port}`]);
      return {
        url: `http://127.0.0.1:${port}`,
        close: () => {
          block();
          server.closeAllConnections();
          server.close();
        },
      };
    };
    const store = () =>
      new SqliteStore({
        path: join(mkdtempSync(join(tmpdir(), 'host-peers-')), 'a.db'),
      });
    const actions =
      'agent:create,agent:share,delegation:delegate,task:dispatch,task:read,capability:notification:use';

    // The peer: it serves the echo agent, and sends push notifications.
    const peer = createLocalApp({
      store: store(),
      pdp: new AllowListPolicy(actions),
      profiles: BUILTIN_PROFILES,
    });
    defineAgents(peer);
    const owner: TrustedPrincipal = {
      id: 'host',
      type: 'service',
      tenantId: 'p',
    };
    const inst = await peer.createInstance(
      {
        definition: { id: 'echo', version: '1.0.0' },
        ownerId: owner.id,
        idempotencyKey: 'echo',
      },
      owner,
    );
    await peer.shareInstance(inst.id, ['a'], owner);
    const pushed: string[] = [];
    const peerServer = createA2AServer(localAppTarget(peer), {
      instanceId: inst.id,
      push: {
        allowUrl: () => true,
        allowHttp: true,
        fetch: async (url, init) => {
          pushed.push(new URL(url).pathname);
          const { status } = await httpFetch(url, init);
          return { status };
        },
      },
    });
    const peerHttp = createA2AHttpHandler(peerServer, {
      authenticate: bearerTokens('peer-token=a', 'p'),
    });
    const b = await open((req, res) => peerHttp.handle(req, res));

    // This host: its listener is there before the app, because the peers need its address.
    const host: { listener?: ReturnType<typeof hostRequestListener> } = {};
    const a = await open((req, res) => host.listener!(req, res));
    const hostPdp = new AllowListPolicy(`${actions},communication:delegate`);
    const link = a2aPeers(
      {
        AGENTROPY_A2A_PEERS: `${b.url}=peer-token`,
        AGENTROPY_A2A_PUSH_SECRET: SECRET,
        AGENTROPY_PUBLIC_URL: a.url,
      },
      hostPdp,
      httpFetch,
    )!;
    const app = createLocalApp({
      store: store(),
      pdp: hostPdp,
      profiles: BUILTIN_PROFILES,
      // The next poll is an hour away: only a notification can bring the result.
      communication: {
        ...link.communication,
        sync: { minMs: 3_600_000, maxMs: 3_600_000 },
      },
    });
    const state = { shuttingDown: false };
    const receiver = link.receiver!(app, state);
    host.listener = hostRequestListener(
      undefined,
      healthHandler(app, state),
      receiver,
    );
    try {
      const user: TrustedPrincipal = { id: 'u', type: 'user', tenantId: 't' };
      const task = await app.delegate(
        {
          target: {
            remote: { endpoint: `${b.url}/a2a`, definitionId: 'echo' },
          },
          input: { hello: 'peer' },
          idempotencyKey: 'k',
          correlationId: 'k',
        },
        user,
      );
      expect((await app.getTask(task.taskId, user)).status).toBe('created');
      await peer.runUntilIdle();
      await peerServer.pushIdle();
      await receiver.idle();
      expect(pushed).toContain(`/a2a/push/${encodeURIComponent(task.taskId)}`);
      expect(await app.getResult(task.taskId, user)).toEqual({ hello: 'peer' });

      // A notification without the task's token is refused; the health endpoints are still there.
      const send = async (method: string, path: string) =>
        (
          await httpFetch(`${a.url}${path}`, {
            method,
            headers: { 'x-a2a-notification-token': 'wrong' },
            body: '',
            redirect: 'manual',
          })
        ).status;
      expect(
        await send('POST', `/a2a/push/${encodeURIComponent(task.taskId)}`),
      ).toBe(401);
      expect(await send('GET', '/readyz')).toBe(200);
    } finally {
      a.close();
      b.close();
      await app.store.close();
      await peer.store.close();
    }
  });

  it('a refresh that fails is logged by its code, and the notification is still answered', async () => {
    const app = createLocalApp({
      store: new SqliteStore({ path: ':memory:' }),
      pdp,
      profiles: BUILTIN_PROFILES,
    }); // no router: refreshing fails
    const state = { shuttingDown: false };
    const receiver = a2aPeers(ok, pdp)!.receiver!(app, state);
    const logged: string[] = [];
    const error = vi.spyOn(console, 'error').mockImplementation((line) => {
      logged.push(String(line));
    });
    try {
      expect(
        await receiver.notify('a2a:1', a2aPushToken(SECRET, 'a2a:1')),
      ).toBe(202);
      await receiver.idle();
      // Nothing is asked, or logged, while the host shuts down.
      state.shuttingDown = true;
      await receiver.notify('a2a:2', a2aPushToken(SECRET, 'a2a:2'));
      await receiver.idle();
    } finally {
      error.mockRestore();
      await app.store.close();
    }
    expect(logged.map((l) => JSON.parse(l) as unknown)).toEqual([
      { level: 'error', event: 'a2a.push', code: 'NoCompatibleRoute' },
    ]);
  });
});

describe('push notifications to the callers of the host (FEAT-117)', () => {
  const KEY = 'a-key-to-seal-with-of-at-least-32-bytes';
  const ok = {
    AGENTROPY_A2A_TOKENS: 's3cret=peer-a,other=peer-b',
    AGENTROPY_A2A_WEBHOOKS: 'https://a.example, https://b.example:8443/',
    AGENTROPY_A2A_WEBHOOK_KEY: KEY,
  };

  it('is off without webhooks, and refuses settings that are not valid without repeating them', async () => {
    expect(a2aWebhooks({})).toBeUndefined();
    expect(a2aWebhooks({ AGENTROPY_A2A_WEBHOOKS: ' , ' })).toBeUndefined();
    const bad: Record<string, string | undefined>[] = [
      ...[
        'hush.example',
        'ftp://hush.example',
        'https://hush.example/hook',
        'https://u:hush@a.example',
        'https://a.example?hush',
        '*',
        'https://a.example,hush',
      ].map((webhooks) => ({ ...ok, AGENTROPY_A2A_WEBHOOKS: webhooks })),
      { ...ok, AGENTROPY_A2A_WEBHOOKS: undefined },
      { ...ok, AGENTROPY_A2A_TOKENS: undefined },
      { ...ok, AGENTROPY_A2A_WEBHOOK_KEY: undefined },
      { ...ok, AGENTROPY_A2A_WEBHOOK_KEY: 'hush' },
    ];
    for (const env of bad) {
      let refused: unknown;
      try {
        a2aWebhooks(env);
      } catch (err) {
        refused = err;
      }
      expect(refused, JSON.stringify(env)).toMatchObject({
        code: 'InvalidConfiguration',
      });
      expect(String(refused)).not.toContain('hush');
      // Checked with the other settings, before a store is opened.
      await expect(
        main({ ...env, AGENTROPY_DB: '/nonexistent/x.db' }),
      ).rejects.toMatchObject({ code: 'InvalidConfiguration' });
    }
  });

  it('allows the listed origins only, each with its scheme and port', () => {
    const allowed = (url: string, webhooks = ok.AGENTROPY_A2A_WEBHOOKS) =>
      a2aWebhooks({ ...ok, AGENTROPY_A2A_WEBHOOKS: webhooks })!.allowUrl(
        new URL(url),
      );
    expect(allowed('https://a.example/any/path?q')).toBe(true);
    expect(allowed('https://b.example:8443/x')).toBe(true);
    for (const other of [
      'http://a.example/',
      'https://a.example:444/',
      'https://b.example/',
      'https://a.example.evil.example/',
      'https://sub.a.example/',
      'http://169.254.169.254/',
    ])
      expect(allowed(other), other).toBe(false);
    expect(allowed('http://a.example/', 'http://a.example')).toBe(true);
  });

  it('seals each secret differently, and opens it with the same key and unchanged only', async () => {
    const sealer = webhookSealer(KEY);
    const one = await sealer.seal('tok-ä');
    expect(await sealer.seal('tok-ä')).not.toBe(one);
    expect(one).not.toContain('tok');
    expect(await webhookSealer(KEY).open(one)).toBe('tok-ä');
    await expect(webhookSealer(`${KEY}!`).open(one)).rejects.toThrow();
    const changed =
      one.slice(0, -2) + (one.at(-2) === 'A' ? 'B' : 'A') + one.at(-1);
    await expect(sealer.open(changed)).rejects.toThrow();
    await expect(sealer.open('v1.')).rejects.toThrow();
  });

  it('tells a caller over HTTP that its task is done, also when the host has restarted meanwhile', async () => {
    const received: { token: unknown; body: string }[] = [];
    const listen = async (
      serve: (req: IncomingMessage, res: ServerResponse) => unknown,
    ) => {
      const server = createServer((req, res) => void serve(req, res));
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
      const { port } = server.address() as AddressInfo;
      const block = allowNetwork([`127.0.0.1:${port}`]);
      return {
        url: `http://127.0.0.1:${port}`,
        close: () => {
          block();
          server.closeAllConnections();
          server.close();
        },
      };
    };
    const hook = await listen(async (req, res) => {
      let body = '';
      for await (const chunk of req) body += String(chunk);
      received.push({ token: req.headers['x-a2a-notification-token'], body });
      res.writeHead(204).end();
    });
    const env = { ...ok, AGENTROPY_A2A_WEBHOOKS: hook.url };
    const path = join(mkdtempSync(join(tmpdir(), 'host-hooks-')), 'a.db');
    /** A host process: the app on the shared database, and its A2A endpoint behind HTTP. */
    const start = async () => {
      const app = createLocalApp({
        store: new SqliteStore({ path }),
        pdp: new AllowListPolicy(
          'agent:create,agent:share,delegation:delegate,task:dispatch,capability:notification:use',
        ),
        profiles: BUILTIN_PROFILES,
      });
      defineAgents(app);
      const webhooks = a2aWebhooks(env)!;
      const a2a = await a2aEndpoint(app, env, {
        ...webhooks,
        fetch: async (url, init) => ({
          status: (await httpFetch(url, init)).status,
        }),
      });
      const http = await listen(
        hostRequestListener(a2a, healthHandler(app, { shuttingDown: false })),
      );
      const rpc = async (method: string, params: unknown) => {
        const res = await httpFetch(`${http.url}/a2a`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'a2a-version': '1.0',
            authorization: 'Bearer s3cret',
          },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
          redirect: 'manual',
        });
        return (await res.json()) as {
          result?: { task?: { id: string } };
          error?: { code: number; message: string };
        };
      };
      return { app, http, rpc };
    };
    const first = await start();
    let second: Awaited<ReturnType<typeof start>> | undefined;
    try {
      const card = await httpFetch(
        `${first.http.url}/.well-known/agent-card.json`,
        { method: 'GET', headers: {}, body: '', redirect: 'manual' },
      );
      expect(await card.json()).toMatchObject({
        capabilities: { pushNotifications: true },
      });
      const ask = async (messageId: string) =>
        (
          await first.rpc('SendMessage', {
            message: {
              role: 'ROLE_USER',
              messageId,
              parts: [{ text: messageId }],
            },
          })
        ).result!.task!.id;
      const register = (taskId: string, url: string, token: string) =>
        first.rpc('CreateTaskPushNotificationConfig', { taskId, url, token });

      const now = await ask('now');
      expect(
        (await register(now, 'http://127.0.0.1:1/', 'tok-0')).error?.message,
      ).toMatch(/not allowed/i);
      expect(
        (await register(now, `${hook.url}/a`, 'tok-1')).error,
      ).toBeUndefined();
      await first.app.runUntilIdle();
      const done = (token: string) =>
        received.some(
          (r) => r.token === token && r.body.includes('TASK_STATE_COMPLETED'),
        );
      await vi.waitFor(() => expect(done('tok-1')).toBe(true), 5_000);

      const later = await ask('later');
      expect(
        (await register(later, `${hook.url}/b`, 'tok-2')).error,
      ).toBeUndefined();
      const stored = await first.app.store.transaction((tx) =>
        tx.find('pushConfigs', {}),
      );
      expect(stored).toHaveLength(2);
      expect(JSON.stringify(stored)).not.toContain('tok-');
      first.http.close();
      await first.app.store.close();

      second = await start();
      await second.app.runUntilIdle();
      await vi.waitFor(() => expect(done('tok-2')).toBe(true), 5_000);
    } finally {
      hook.close();
      first.http.close();
      await first.app.store.close();
      second?.http.close();
      await second?.app.store.close();
    }
  });
});

describe('host settings, main module and compaction schedule (FEAT-073)', () => {
  it('FEAT-073: a non-numeric setting stops the start with InvalidConfiguration, before anything is opened', async () => {
    for (const [name, value] of [
      ['AGENTROPY_TICK_MS', 'abc'],
      ['AGENTROPY_TICK_MS', '0'],
      ['AGENTROPY_TICK_MS', '2.5'],
      ['PORT', 'http'],
      ['PORT', '70000'],
      ['AGENTROPY_OUTBOX_POISON_AFTER', '-1'],
      ['AGENTROPY_COMPACT_EVERY_MS', 'daily'],
      ['AGENTROPY_COMPACT_RETAIN_MS', '-5'],
      ['AGENTROPY_DRAIN_MS', 'soon'],
    ] as const) {
      const env = { AGENTROPY_DB: ':memory:', [name]: value };
      expect(() => parseHostEnv(env), `${name}=${value}`).toThrow(
        expect.objectContaining({ code: 'InvalidConfiguration' }),
      );
      await expect(main(env)).rejects.toMatchObject({
        code: 'InvalidConfiguration',
      });
    }
    expect(parseHostEnv({})).toMatchObject({
      tickMs: 250,
      port: 8080,
      drainMs: 20_000,
    });
    expect(parseHostEnv({}).compaction).toBeUndefined();
    expect(
      parseHostEnv({
        AGENTROPY_TICK_MS: '50',
        PORT: '0',
        AGENTROPY_COMPACT_EVERY_MS: '3600000',
      }),
    ).toMatchObject({
      tickMs: 50,
      port: 0,
      compaction: { everyMs: 3_600_000, retainMs: 7 * 24 * 3_600_000 },
    });
  });

  it('FIX-086: a timer setting above the largest timer delay (2^31-1 ms) is refused, not shortened to 1 ms', async () => {
    for (const name of [
      'AGENTROPY_TICK_MS',
      'AGENTROPY_DRAIN_MS',
      'AGENTROPY_COMPACT_EVERY_MS',
    ]) {
      const env = { AGENTROPY_DB: ':memory:', [name]: '3000000000' };
      expect(() => parseHostEnv(env), name).toThrow(
        expect.objectContaining({ code: 'InvalidConfiguration' }),
      );
      await expect(main(env), name).rejects.toMatchObject({
        code: 'InvalidConfiguration',
      });
    }
    expect(
      parseHostEnv({
        AGENTROPY_TICK_MS: '2147483647',
        AGENTROPY_DRAIN_MS: '2147483647',
      }),
    ).toMatchObject({ tickMs: 2_147_483_647, drainMs: 2_147_483_647 });
  });

  it('FEAT-073: a configured schedule calls compact until it is stopped, and a failing run is logged without stopping it', async () => {
    const app = createLocalApp({
      store: new SqliteStore({ path: ':memory:' }),
      pdp: new AllowListPolicy(''),
      profiles: BUILTIN_PROFILES,
    });
    const runs: number[] = [];
    let fail = true;
    const compact = vi
      .spyOn(app, 'compact')
      .mockImplementation(async (retainMs, caller) => {
        runs.push(retainMs);
        expect(caller).toMatchObject({ type: 'service' });
        if (fail) {
          fail = false;
          throw new Error('store down');
        }
        return {} as never;
      });
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const stop = startCompaction(app, { everyMs: 5, retainMs: 1_000 }, 't');
      await vi.waitFor(() => expect(runs.length).toBeGreaterThanOrEqual(3));
      expect(new Set(runs)).toEqual(new Set([1_000]));
      const line = JSON.parse(String(log.mock.calls[0]?.[0])) as Record<
        string,
        unknown
      >;
      expect(line).toMatchObject({ level: 'error', event: 'compaction' });
      expect(JSON.stringify(line)).not.toContain('store down');
      stop();
      const calls = compact.mock.calls.length;
      await new Promise((r) => setTimeout(r, 30));
      expect(compact.mock.calls.length).toBe(calls);
    } finally {
      log.mockRestore();
    }
  });

  it('FEAT-073: the main module is found by path, not by comparing URL strings', () => {
    const at = (...parts: string[]) => resolve(...parts);
    const host = at('app', 'dist', 'host.js');
    expect(isMainModule(pathToFileURL(host).href, host)).toBe(true);
    // The same file named another way: with `..` in the path, and as node reports it.
    expect(
      isMainModule(
        pathToFileURL(host).href,
        at('app', 'dist', '..', 'dist', 'host.js'),
      ),
    ).toBe(true);
    // An encoded URL against the path it stands for (a space is %20 in the URL).
    const spaced = at('app', 'my dir', 'host.js');
    expect(pathToFileURL(spaced).href).toContain('%20');
    expect(isMainModule(pathToFileURL(spaced).href, spaced)).toBe(true);
    expect(
      isMainModule(pathToFileURL(host).href, at('app', 'dist', 'other.js')),
    ).toBe(false);
    expect(isMainModule(pathToFileURL(host).href, undefined)).toBe(false);
    expect(isMainModule('not a url', host)).toBe(false);
  });
});
