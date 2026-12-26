/**
 * Container host (FEAT-028.8, M3-08): runs one Agentropy runtime as a long-lived process with health endpoints, for
 * the image in deploy/Dockerfile and the Kubernetes/OpenShift manifests in deploy/. Applications replace
 * `defineAgents` with their own definitions and plug in their real policy point, audit sink and credentials.
 *
 * Configuration (environment):
 * - AGENTROPY_DB          SQLite file path on a persistent volume (default /data/agentropy.db)
 * - AGENTROPY_PG_URL      PostgreSQL connection URL: use PostgreSQL instead of SQLite (the `pg` driver is an optional
 *                         dependency loaded only then); several replicas may share the database, the pod name
 *                         (HOSTNAME) becomes the worker and outbox-relay ID
 * - AGENTROPY_PG_CONNECT_TIMEOUT_MS, AGENTROPY_PG_STATEMENT_TIMEOUT_MS, AGENTROPY_PG_LOCK_TIMEOUT_MS
 *                         how long the pool waits for a connection (default 10000), and the per-transaction
 *                         `statement_timeout` (30000) and `lock_timeout` (10000); positive integers in ms. A dropped
 *                         connection is not fatal: an idle one is logged as one JSON line (`event: pg.pool.error`), one
 *                         in use fails its transaction, and the runtime keeps its work until the database is back
 * - AGENTROPY_COMPACT_EVERY_MS  run `compact` (Operations, retention and compaction) every this many ms; off when unset.
 *                         AGENTROPY_COMPACT_RETAIN_MS is how long finished work is kept first (default 7 days)
 * - AGENTROPY_DRAIN_MS    longest SIGTERM waits for running executions (default 20000, under the manifests' 60 s grace period);
 *                         the rest are aborted and their leases expired, so another replica resumes them at once
 * - PORT                  health port (default 8080)
 * - AGENTROPY_ALLOW       comma-separated policy actions the sample policy allows; everything else is denied (with the
 *                         A2A endpoint the host's own setup needs `agent:create` and `agent:share`)
 * - AGENTROPY_TICK_MS     scheduler interval (default 250)
 * - AGENTROPY_OUTBOX_POISON_AFTER  give up on an outbox row after this many failed deliveries (default: never, which keeps
 *                         event order but lets one failing consumer hold back every later row; /readyz reports
 *                         `outboxStuck` while rows are held back; /readyz reports `auditStuck` while the audit sink
 *                         refuses rows)
 * - AGENTROPY_OTLP_ENDPOINT  base URL of an OTLP/HTTP collector (e.g. http://collector:4318): traces and metrics are
 *                         exported to `<base>/v1/traces` and `<base>/v1/metrics` (the OpenTelemetry packages are optional
 *                         dependencies loaded only then); AGENTROPY_SERVICE_NAME names the service (default agentropy-host)
 * - AGENTROPY_A2A_TOKENS  enables the A2A endpoint: comma-separated `token=principalId` bearer tokens (sample
 *                         authentication; replace `bearerTokens` with your identity provider)
 * - AGENTROPY_TENANT      tenant of those principals and of the exposed instance (default `default`)
 * - AGENTROPY_PUBLIC_URL  external base URL written into the AgentCard (default http://localhost:PORT)
 * - AGENTROPY_A2A_PEERS   lets agents delegate to A2A peers (`target.remote`): comma-separated `origin=token` entries,
 *                         such as `https://agents.example.com=secret`. No other origin can be called, and a
 *                         token goes to its own peer only. The sample policy needs `communication:delegate` for it, on
 *                         top of what the delegating agent needs
 * - AGENTROPY_A2A_PUSH_SECRET  asks those peers to send push notifications to `AGENTROPY_PUBLIC_URL` (then required), so
 *                         that a remote result arrives at once instead of at the next poll. At least 32 bytes, the same on
 *                         every replica
 * - AGENTROPY_A2A_WEBHOOKS  lets the callers of the A2A endpoint have push notifications sent to them: comma-separated
 *                         origins, such as `https://client.example.com`. A webhook anywhere else is refused. It needs
 *                         AGENTROPY_A2A_WEBHOOK_KEY (at least 32 bytes, the same on every replica), which encrypts the
 *                         tokens that callers register with their webhooks
 *
 * Every numeric setting is checked when the host starts: one that is not a whole number in its range (a typo such as
 * `AGENTROPY_TICK_MS=fast`) stops the start with `InvalidConfiguration` instead of becoming a 1 ms interval. A time
 * setting is at most 2147483647 ms (about 24.8 days), the longest delay a Node.js timer keeps (FIX-086).
 *
 * Endpoints: GET /healthz (process alive), GET /readyz (store answers a transaction, the scheduler loop is not
 * stalled, not shutting down); with AGENTROPY_A2A_TOKENS also POST /a2a (A2A JSON-RPC, SSE streaming) and
 * GET /.well-known/agent-card.json, and with AGENTROPY_A2A_PUSH_SECRET POST /a2a/push/<task> (push notifications of the
 * peers, authenticated by a token per task). A scheduler tick that fails is logged to stderr and the loop goes on. A request
 * whose handler fails is answered 500 and logged as one JSON line (`hostRequestListener`).
 * SIGTERM (see `shutdownHost`): readiness drops, the listener closes and open connections (A2A streams) are cut, the
 * scheduler stops and running executions finish (up to AGENTROPY_DRAIN_MS, then they are handed over), then the store
 * closes. An unhandled rejection is logged as one
 * JSON line and ends the process with status 1.
 */
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  hkdfSync,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import {
  AgentropyError,
  BUILTIN_PROFILES,
  type PolicyDecision,
  type PolicyDecisionPoint,
  type PolicyRequest,
  type TrustedPrincipal,
} from '@agentropy/core';
import {
  A2ACommunicationProvider,
  DefaultCommunicationRouter,
  agentCardForDefinition,
  openTelemetry,
  createA2AHttpHandler,
  createA2APushReceiver,
  createA2AServer,
  createLocalApp,
  localAppTarget,
  type A2AHttpHandler,
  type A2AProviderOptions,
  type A2APushOptions,
  type A2APushReceiver,
  type A2ASecretSealer,
  type LocalApp,
  type SchedulerStatus,
} from '@agentropy/runtime';
import { PostgresStore, type PgPool } from '@agentropy/store-postgres';
import type { Store, Telemetry } from '@agentropy/core';
import { SqliteStore } from '@agentropy/store-sqlite';
import { randomUUID } from 'node:crypto';

/** Sample policy: allow-list from configuration, deny by default. Replace with your PDP. */
export class AllowListPolicy implements PolicyDecisionPoint {
  private readonly allowed: Set<string>;
  constructor(actions: string) {
    this.allowed = new Set(
      actions
        .split(',')
        .map((a) => a.trim())
        .filter(Boolean),
    );
  }
  async decide(request: PolicyRequest): Promise<PolicyDecision> {
    return this.allowed.has(request.action)
      ? { effect: 'allow' }
      : { effect: 'deny', reason: 'not in AGENTROPY_ALLOW' };
  }
}

export interface HostState {
  shuttingDown: boolean;
}

/** Ticks that may fail in a row before readiness drops. */
const STALLED_AFTER_FAILURES = 3;

/**
 * A started scheduler loop counts as stalled when its last good tick is older than 30 s (or 20 intervals, whichever
 * is longer) or when `STALLED_AFTER_FAILURES` ticks failed in a row (FEAT-037.1).
 */
export function schedulerStalled(s: SchedulerStatus, nowMs: number): boolean {
  if (!s.running) return false;
  if (s.consecutiveFailures >= STALLED_AFTER_FAILURES) return true;
  const last = Date.parse(s.lastTickAt ?? s.startedAt ?? '');
  return (
    Number.isFinite(last) &&
    nowMs - last > Math.max(30_000, 20 * (s.intervalMs ?? 250))
  );
}

/** Request handler for the health port; exported for tests (no socket needed). */
export function healthHandler(
  app: LocalApp,
  state: HostState,
  now: () => number = Date.now,
) {
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const send = (status: number, body: Record<string, unknown>) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (req.method !== 'GET') return send(405, { error: 'method not allowed' });
    if (req.url === '/healthz') return send(200, { status: 'ok' });
    if (req.url === '/readyz') {
      if (state.shuttingDown) return send(503, { status: 'shutting-down' });
      try {
        await app.store.transaction((tx) =>
          tx.get('leases', 'readiness-probe'),
        );
      } catch {
        // No error details on an unauthenticated endpoint.
        return send(503, { status: 'store-unavailable' });
      }
      if (schedulerStalled(app.schedulerStatus(), now()))
        return send(503, { status: 'scheduler-stalled' });
      // Rows a failing consumer holds back are a detail, not a reason to leave the service: the pod still serves.
      const stuck = await app.relay.stuck(5).catch(() => []);
      // The same for audit rows a sink keeps refusing (FEAT-075): the pod serves, the audit trail is behind.
      const auditStuck = app.auditForwarder
        ? await app.auditForwarder.stuck(5).catch(() => [])
        : [];
      return send(200, {
        status: 'ready',
        ...(stuck.length ? { outboxStuck: stuck.length } : {}),
        ...(auditStuck.length ? { auditStuck: auditStuck.length } : {}),
      });
    }
    return send(404, { error: 'not found' });
  };
}

/**
 * The host's request listener (FIX-049): the A2A endpoint and the push receiver first, when there are any, then the
 * health handler. A
 * handler that rejects is contained here: the request is answered `500` without details (or its connection is cut
 * when the response already started) and logged as one line, so no request can end the process through the
 * unhandled-rejection handler. The returned promise never rejects.
 */
export function hostRequestListener(
  a2a: A2AHttpHandler | undefined,
  health: (req: IncomingMessage, res: ServerResponse) => Promise<void>,
  push?: Pick<A2APushReceiver, 'handle'>,
): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  return async (req, res) => {
    try {
      if (a2a && (await a2a.handle(req, res))) return;
      if (push && (await push.handle(req, res))) return;
      await health(req, res);
    } catch (err) {
      console.error(
        JSON.stringify({
          level: 'error',
          event: 'http.request',
          error: err instanceof Error ? err.name : 'Error',
        }),
      );
      try {
        if (res.headersSent) res.destroy();
        else {
          res.writeHead(500, { 'content-type': 'application/json' });
          res.end('{"error":"internal error"}');
        }
      } catch {
        // The connection is already gone.
      }
    }
  };
}

const digest = (s: string) => createHash('sha256').update(s).digest();

const parseTokens = (spec: string) =>
  spec
    .split(',')
    .map((e) => e.trim())
    .filter(Boolean)
    .map((e) => {
      const i = e.indexOf('=');
      if (i <= 0 || i === e.length - 1)
        throw new Error('AGENTROPY_A2A_TOKENS entries are token=principalId');
      return { token: e.slice(0, i), id: e.slice(i + 1) };
    });

/** The peer principal IDs named in a token spec. */
export const tokenPrincipals = (spec: string): string[] => [
  ...new Set(parseTokens(spec).map((e) => e.id)),
];

/**
 * Sample A2A authentication: static bearer tokens (`token=principalId`, comma-separated), all principals in one
 * tenant. Tokens are compared in constant time. Peers are `user` principals, not `service` ones: a service is
 * tenant-wide (it sees and can cancel every task of the tenant), a peer must see only the tasks it delegated
 * (TASK-035.1). Replace with your identity provider (OIDC/JWT verification, mTLS, or headers from a trusted
 * gateway).
 */
export function bearerTokens(
  spec: string,
  tenantId: string,
): (req: IncomingMessage) => Promise<TrustedPrincipal | undefined> {
  const entries = parseTokens(spec).map((e) => ({
    digest: digest(e.token),
    id: e.id,
  }));
  return async (req) => {
    const m = /^Bearer (\S+)$/.exec(String(req.headers.authorization ?? ''));
    if (!m) return undefined;
    const d = digest(m[1]!);
    const hit = entries.find((e) => timingSafeEqual(e.digest, d));
    return hit ? { id: hit.id, type: 'user', tenantId } : undefined;
  };
}

/**
 * Encrypts the secrets that callers register with their webhooks (AES-256-GCM, a key derived from `secret`), so that
 * the database holds none in the clear. Replace with your key service. A changed secret opens nothing sealed before.
 */
export function webhookSealer(secret: string): A2ASecretSealer {
  const key = Buffer.from(
    hkdfSync('sha256', secret, '', 'agentropy/a2a-webhook/v1', 32),
  );
  return {
    seal: async (plain) => {
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', key, iv);
      const text = Buffer.concat([
        cipher.update(plain, 'utf8'),
        cipher.final(),
      ]);
      return `v1.${Buffer.concat([iv, cipher.getAuthTag(), text]).toString('base64url')}`;
    },
    open: async (sealed) => {
      const raw = Buffer.from(sealed.replace(/^v1\./, ''), 'base64url');
      const decipher = createDecipheriv(
        'aes-256-gcm',
        key,
        raw.subarray(0, 12),
        { authTagLength: 16 },
      ).setAuthTag(raw.subarray(12, 28));
      return Buffer.concat([
        decipher.update(raw.subarray(28)),
        decipher.final(),
      ]).toString('utf8');
    },
  };
}

/**
 * Push notifications to the callers of the A2A endpoint, from `AGENTROPY_A2A_WEBHOOKS`, or undefined without it. A caller
 * names the URL that the host then calls, so only the origins listed here are allowed. A setting that is not valid is
 * `InvalidConfiguration`; the message does not repeat the value.
 */
export function a2aWebhooks(
  env: Record<string, string | undefined>,
): Omit<A2APushOptions, 'store'> | undefined {
  const invalid = (message: string) =>
    new AgentropyError('InvalidConfiguration', message);
  const key = env.AGENTROPY_A2A_WEBHOOK_KEY;
  const entries = (env.AGENTROPY_A2A_WEBHOOKS ?? '')
    .split(',')
    .map((e) => e.trim())
    .filter(Boolean);
  if (!entries.length) {
    if (key)
      throw invalid('AGENTROPY_A2A_WEBHOOK_KEY needs AGENTROPY_A2A_WEBHOOKS');
    return undefined;
  }
  if (!env.AGENTROPY_A2A_TOKENS)
    throw invalid(
      'AGENTROPY_A2A_WEBHOOKS needs AGENTROPY_A2A_TOKENS, the callers whose tasks it is about',
    );
  if (!key || Buffer.byteLength(key) < 32)
    throw invalid(
      'AGENTROPY_A2A_WEBHOOKS needs AGENTROPY_A2A_WEBHOOK_KEY of at least 32 bytes',
    );
  const origins = new Set(
    entries.map((entry, n) => {
      const url = URL.canParse(entry) ? new URL(entry) : undefined;
      if (
        !url ||
        !/^https?:$/.test(url.protocol) ||
        url.href !== `${url.origin}/`
      )
        throw invalid(
          `AGENTROPY_A2A_WEBHOOKS entry ${n + 1} is not an origin, such as https://client.example.com`,
        );
      return url.origin;
    }),
  );
  return {
    // The operator has written each origin with its scheme: http: is called only where that is what the list says.
    allowUrl: (url) => origins.has(url.origin),
    allowHttp: true,
    sealer: webhookSealer(key),
    onDeliveryError: (e) =>
      console.error(
        JSON.stringify({ level: 'error', event: 'a2a.webhook', ...e }),
      ),
  };
}

/** The A2A endpoint exposing the sample `echo` agent, or undefined when AGENTROPY_A2A_TOKENS is not set. */
export async function a2aEndpoint(
  app: LocalApp,
  env: Record<string, string | undefined>,
  /** Push notifications to the callers ({@link a2aWebhooks}); their configs are kept in the store of the app. */
  webhooks?: Omit<A2APushOptions, 'store'>,
): Promise<A2AHttpHandler | undefined> {
  if (!env.AGENTROPY_A2A_TOKENS) return undefined;
  const tenantId = env.AGENTROPY_TENANT ?? 'default';
  const host: TrustedPrincipal = { id: 'host', type: 'service', tenantId };
  const def = app.definitions.get({ id: 'echo', version: '1.0.0' });
  if (!def) throw new Error('echo agent is not defined');
  const inst = await app.createInstance(
    {
      definition: { id: def.id, version: def.version },
      ownerId: host.id,
      idempotencyKey: 'host-a2a-echo',
    },
    host,
  );
  // Peers are not the owner: the instance accepts work only from principals it is shared with, and each peer then
  // sees only its own tasks.
  await app.shareInstance(
    inst.id,
    tokenPrincipals(env.AGENTROPY_A2A_TOKENS),
    host,
  );
  const url = `${env.AGENTROPY_PUBLIC_URL ?? `http://localhost:${env.PORT ?? 8080}`}/a2a`;
  const server = createA2AServer(localAppTarget(app), {
    instanceId: inst.id,
    ...(webhooks ? { push: { ...webhooks, store: app.store } } : {}),
  });
  // Goes on with the notifications of the process before this one, while the host starts.
  server.resumePush().catch((err: unknown) =>
    console.error(
      JSON.stringify({
        level: 'error',
        event: 'a2a.webhook.resume',
        code: err instanceof AgentropyError ? err.code : 'Internal',
      }),
    ),
  );
  return createA2AHttpHandler(server, {
    authenticate: bearerTokens(env.AGENTROPY_A2A_TOKENS, tenantId),
    agentCard: agentCardForDefinition(def, url, {
      securitySchemes: {
        bearer: { httpAuthSecurityScheme: { scheme: 'Bearer' } },
      },
      security: [{ bearer: [] }],
      streaming: true,
      pushNotifications: webhooks !== undefined,
    }),
  });
}

/** What the host needs to work with A2A peers, from the environment (FEAT-111). */
export interface PeerLinks {
  /** For `createLocalApp({ communication })`. */
  communication: { router: DefaultCommunicationRouter };
  /** The receiver of the peers' push notifications, when `AGENTROPY_A2A_PUSH_SECRET` is set. */
  receiver?: (app: LocalApp, state: HostState) => A2APushReceiver;
}

/**
 * The A2A peers of `AGENTROPY_A2A_PEERS`, or undefined without them. An agent can name any endpoint, so only the
 * origins listed here are called, and each gets its own token and never another peer's. A setting that is not valid is
 * `InvalidConfiguration`; the message names the setting and not its value, which holds secrets.
 */
export function a2aPeers(
  env: Record<string, string | undefined>,
  pdp: PolicyDecisionPoint,
  /** The transport, for tests (default: the global `fetch`). */
  fetch?: A2AProviderOptions['fetch'],
): PeerLinks | undefined {
  const invalid = (message: string) =>
    new AgentropyError('InvalidConfiguration', message);
  const secret = env.AGENTROPY_A2A_PUSH_SECRET;
  const entries = (env.AGENTROPY_A2A_PEERS ?? '')
    .split(',')
    .map((e) => e.trim())
    .filter(Boolean);
  if (!entries.length) {
    if (secret)
      throw invalid('AGENTROPY_A2A_PUSH_SECRET needs AGENTROPY_A2A_PEERS');
    return undefined;
  }
  const publicUrl = env.AGENTROPY_PUBLIC_URL;
  if (secret && !publicUrl)
    throw invalid(
      'AGENTROPY_A2A_PUSH_SECRET needs AGENTROPY_PUBLIC_URL, where the peers can reach this host',
    );

  const tokens = new Map<string, string>();
  entries.forEach((entry, n) => {
    const i = entry.indexOf('=');
    const token = i < 0 ? '' : entry.slice(i + 1);
    let url: URL | undefined;
    try {
      url = new URL(entry.slice(0, Math.max(i, 0)));
    } catch {
      // Refused below.
    }
    if (
      !url ||
      !/^https?:$/.test(url.protocol) ||
      url.href !== `${url.origin}/` ||
      !/^[\x21-\x7e]+$/.test(token)
    )
      throw invalid(
        `AGENTROPY_A2A_PEERS entry ${n + 1} is not origin=token, such as https://agents.example.com=secret`,
      );
    if (tokens.has(url.origin))
      throw invalid(
        `AGENTROPY_A2A_PEERS entry ${n + 1} repeats an origin that is listed before`,
      );
    tokens.set(url.origin, token);
  });

  const router = new DefaultCommunicationRouter(pdp);
  router.register(
    new A2ACommunicationProvider({
      // The operator has written each origin with its scheme: http: is called only where that is what the list says.
      allowEndpoint: (url) => tokens.has(url.origin),
      allowHttp: true,
      credentialRef: 'a2a-peer',
      credentials: {
        resolve: async (_ref, { audience }) => ({
          token: tokens.get(audience ?? ''),
        }),
      },
      ...(fetch ? { fetch } : {}),
      ...(secret && publicUrl
        ? {
            push: {
              publicUrl,
              secret,
              allowHttp: publicUrl.startsWith('http:'),
            },
          }
        : {}),
    }),
  );
  return {
    communication: { router },
    ...(secret
      ? {
          receiver: (app: LocalApp, state: HostState) =>
            createA2APushReceiver({
              secret,
              refresh: async (taskId) => {
                // The store is about to close; the next poll finds what this one would have.
                if (state.shuttingDown) return;
                try {
                  await app.refreshRemote(taskId);
                } catch (err) {
                  console.error(
                    JSON.stringify({
                      level: 'error',
                      event: 'a2a.push',
                      code:
                        err instanceof AgentropyError ? err.code : 'Internal',
                    }),
                  );
                }
              },
            }),
        }
      : {}),
  };
}

/** Sample agent so the image does something; replace with your own definitions. */
export function defineAgents(app: LocalApp): void {
  app.define(
    {
      id: 'echo',
      version: '1.0.0',
      displayName: 'Echo',
      profile: { id: 'task', version: '1.0.0' },
      implementation: {
        providerId: 'native-ts',
        providerVersion: '1.0.0',
        artifact: { id: 'echo', version: '1.0.0' },
      },
      inputSchema: true,
      runtimeRequirements: { guarantees: [] },
      policyRef: { id: 'default', version: '1.0.0' },
    },
    { handle: async (inv) => ({ kind: 'completed', output: inv.input }) },
  );
}

/**
 * Orderly shutdown (FEAT-037.3): mark not ready, stop accepting connections and cut the open ones (SSE streams would
 * otherwise hold the server until the pod's SIGKILL), stop the scheduler and wait for running executions, and only
 * then close the store. Safe to call twice.
 */
export async function shutdownHost(h: {
  state: HostState;
  server: Server;
  stop: (options?: { drainMs?: number }) => Promise<void>;
  app: LocalApp;
  /** Longest running executions are waited for (FEAT-072); then they are aborted and handed to another replica. */
  drainMs?: number;
  /** Flushes telemetry after the last execution finished (spans of the final work are not lost). */
  flush?: () => Promise<void>;
}): Promise<void> {
  if (h.state.shuttingDown) return;
  h.state.shuttingDown = true;
  h.server.close();
  h.server.closeAllConnections();
  await h.stop(h.drainMs === undefined ? {} : { drainMs: h.drainMs });
  await h.flush?.().catch(() => undefined);
  await h.app.store.close();
}

/** The OpenTelemetry modules the host loads (all optional dependencies, imported only with an OTLP endpoint). */
export type OtelLoader = (name: string) => Promise<any>; // eslint-disable-line @typescript-eslint/no-explicit-any

/**
 * Telemetry from the environment (FEAT-037.3): with `AGENTROPY_OTLP_ENDPOINT` spans and metrics go to an OTLP/HTTP
 * collector through the OpenTelemetry SDK; without it nothing is loaded and telemetry is off. `shutdown` flushes and
 * stops the exporters.
 */
export async function telemetryFromEnv(
  env: Record<string, string | undefined>,
  load: OtelLoader = (name) => import(/* @vite-ignore */ name),
): Promise<{ telemetry?: Telemetry; shutdown: () => Promise<void> }> {
  const base = env.AGENTROPY_OTLP_ENDPOINT?.replace(/\/+$/, '');
  if (!base) return { shutdown: async () => undefined };
  const [api, trace, metrics, resources, traceExporter, metricExporter] =
    await Promise.all(
      [
        '@opentelemetry/api',
        '@opentelemetry/sdk-trace',
        '@opentelemetry/sdk-metrics',
        '@opentelemetry/resources',
        '@opentelemetry/exporter-trace-otlp-http',
        '@opentelemetry/exporter-metrics-otlp-http',
      ].map((name) => load(name)),
    );
  const resource = resources.resourceFromAttributes({
    'service.name': env.AGENTROPY_SERVICE_NAME ?? 'agentropy-host',
    ...(env.HOSTNAME ? { 'service.instance.id': env.HOSTNAME } : {}),
  });
  const tracerProvider = new trace.TracerProvider({
    resource,
    spanProcessors: [
      new trace.BatchSpanProcessor({
        exporter: new traceExporter.OTLPTraceExporter({
          url: `${base}/v1/traces`,
        }),
      }),
    ],
  });
  const meterProvider = new metrics.MeterProvider({
    resource,
    readers: [
      new metrics.PeriodicExportingMetricReader({
        exporter: new metricExporter.OTLPMetricExporter({
          url: `${base}/v1/metrics`,
        }),
        exportIntervalMillis: 15_000,
      }),
    ],
  });
  return {
    telemetry: openTelemetry({
      api,
      tracer: tracerProvider.getTracer('agentropy'),
      meter: meterProvider.getMeter('agentropy'),
    }),
    shutdown: async () => {
      await Promise.allSettled([
        tracerProvider.shutdown(),
        meterProvider.shutdown(),
      ]);
    },
  };
}

/** The `pg` pool as far as the host uses it: a store pool that is also an event emitter. */
export interface HostPgPool extends PgPool {
  on(event: 'error', listener: (err: Error) => void): unknown;
}

/** The `pg` module's `Pool`, as far as the host uses it. */
export interface PgModule {
  Pool: new (options: {
    connectionString: string;
    connectionTimeoutMillis: number;
  }) => HostPgPool;
}

/**
 * The largest delay a Node.js timer keeps (2^31-1 ms, about 24.8 days): a longer one is shortened to 1 ms with only a
 * warning, so a setting meant as "very long" would become a busy loop or no wait at all (FIX-086).
 */
const MAX_TIMER_MS = 2_147_483_647;

/** A positive integer number of milliseconds, at most `MAX_TIMER_MS`, from the environment, or the default; anything else is refused. */
function envMs(
  env: Record<string, string | undefined>,
  name: string,
  fallback: number,
): number {
  const raw = env[name];
  if (raw === undefined) return fallback;
  const ms = Number(raw);
  if (
    raw.trim() === '' ||
    !Number.isSafeInteger(ms) ||
    ms < 1 ||
    ms > MAX_TIMER_MS
  )
    throw new AgentropyError(
      'InvalidConfiguration',
      `${name} must be a positive integer number of milliseconds, at most ${MAX_TIMER_MS}`,
    );
  return ms;
}

/** A whole number in `[min, max]` from the environment, or the default; anything else is refused. */
function envInt(
  env: Record<string, string | undefined>,
  name: string,
  fallback: number,
  min: number,
  max = Number.MAX_SAFE_INTEGER,
): number {
  const raw = env[name];
  if (raw === undefined) return fallback;
  const n = Number(raw);
  if (raw.trim() === '' || !Number.isSafeInteger(n) || n < min || n > max)
    throw new AgentropyError(
      'InvalidConfiguration',
      `${name} must be a whole number from ${min} to ${max}`,
    );
  return n;
}

/** Everything the host reads from its numeric settings, checked in one place before anything is opened. */
export interface HostSettings {
  tickMs: number;
  port: number;
  drainMs: number;
  poisonAfter?: number;
  /** Present when `AGENTROPY_COMPACT_EVERY_MS` is set. */
  compaction?: { everyMs: number; retainMs: number };
}

export function parseHostEnv(
  env: Record<string, string | undefined>,
): HostSettings {
  const everyMs = env.AGENTROPY_COMPACT_EVERY_MS;
  const retainMs = envInt(
    env,
    'AGENTROPY_COMPACT_RETAIN_MS',
    7 * 24 * 3_600_000,
    0,
  );
  return {
    tickMs: envInt(env, 'AGENTROPY_TICK_MS', 250, 1, MAX_TIMER_MS),
    port: envInt(env, 'PORT', 8080, 0, 65_535),
    drainMs: envInt(env, 'AGENTROPY_DRAIN_MS', 20_000, 1, MAX_TIMER_MS),
    ...(env.AGENTROPY_OUTBOX_POISON_AFTER
      ? {
          poisonAfter: envInt(env, 'AGENTROPY_OUTBOX_POISON_AFTER', 1, 1),
        }
      : {}),
    ...(everyMs !== undefined
      ? {
          compaction: {
            everyMs: envInt(
              env,
              'AGENTROPY_COMPACT_EVERY_MS',
              1,
              1,
              MAX_TIMER_MS,
            ),
            retainMs,
          },
        }
      : {}),
  };
}

/**
 * Runs `compact` every `everyMs` as the host's own service principal until the returned function is called (the
 * documented operator task of Operations, "Retention and compaction"). A run that fails is logged as one JSON line
 * with the error code only, and the next one is tried at the next interval; runs never overlap.
 */
export function startCompaction(
  app: LocalApp,
  schedule: { everyMs: number; retainMs: number },
  tenantId: string,
): () => void {
  const host: TrustedPrincipal = { id: 'host', type: 'service', tenantId };
  let running = false;
  const timer = setInterval(() => {
    if (running) return;
    running = true;
    app
      .compact(schedule.retainMs, host)
      .catch((err: unknown) =>
        console.error(
          JSON.stringify({
            level: 'error',
            event: 'compaction',
            code: err instanceof AgentropyError ? err.code : 'Internal',
          }),
        ),
      )
      .finally(() => {
        running = false;
      });
  }, schedule.everyMs);
  timer.unref();
  return () => clearInterval(timer);
}

/** True when this module is the one node was started with: compared as paths, so encoded and Windows paths agree. */
export function isMainModule(
  moduleUrl: string,
  argv1: string | undefined,
): boolean {
  if (!argv1) return false;
  try {
    return resolve(fileURLToPath(moduleUrl)) === resolve(argv1);
  } catch {
    return false;
  }
}

/**
 * The store the environment asks for: PostgreSQL with `AGENTROPY_PG_URL` (several replicas can share it; the pod
 * name is the worker and relay ID), otherwise the SQLite file. The `pg` driver is imported only for PostgreSQL, so
 * the SQLite image path never loads it (FEAT-041.2).
 */
export async function openStore(
  env: Record<string, string | undefined>,
  loadPg: () => Promise<PgModule> = () =>
    import(/* @vite-ignore */ 'pg' as string) as Promise<PgModule>,
): Promise<{ store: Store; workerId?: string }> {
  const url = env.AGENTROPY_PG_URL;
  if (!url)
    return {
      store: new SqliteStore({
        path: env.AGENTROPY_DB ?? '/data/agentropy.db',
      }),
    };
  const connectionTimeoutMillis = envMs(
    env,
    'AGENTROPY_PG_CONNECT_TIMEOUT_MS',
    10_000,
  );
  const statementTimeoutMs = envMs(
    env,
    'AGENTROPY_PG_STATEMENT_TIMEOUT_MS',
    30_000,
  );
  const lockTimeoutMs = envMs(env, 'AGENTROPY_PG_LOCK_TIMEOUT_MS', 10_000);
  const { Pool } = await loadPg();
  const pool = new Pool({ connectionString: url, connectionTimeoutMillis });
  // pg emits `error` on the pool when an idle connection is dropped (a database restart or failover); an
  // unhandled `error` event ends the process, and every replica would go at once. The pool discards the connection
  // and the next transaction opens a new one. The message is left out: it can carry the server's address.
  pool.on('error', (err) => {
    const code = (err as { code?: unknown }).code;
    console.error(
      JSON.stringify({
        level: 'error',
        event: 'pg.pool.error',
        error: err instanceof Error ? err.name : 'Error',
        ...(typeof code === 'string' ? { code } : {}),
      }),
    );
  });
  return {
    store: new PostgresStore({
      pool,
      ownsConnection: true,
      statementTimeoutMs,
      lockTimeoutMs,
    }),
    workerId: env.HOSTNAME ?? `host-${randomUUID()}`,
  };
}

export async function main(env = process.env): Promise<void> {
  // Settings first: a typo stops the start before a store is opened or a port is bound.
  const settings = parseHostEnv(env);
  const pdp = new AllowListPolicy(env.AGENTROPY_ALLOW ?? '');
  const peers = a2aPeers(env, pdp);
  const webhooks = a2aWebhooks(env);
  const { store, workerId } = await openStore(env);
  const otel = await telemetryFromEnv(env);
  const app = createLocalApp({
    store,
    ...(otel.telemetry ? { telemetry: otel.telemetry } : {}),
    ...(settings.poisonAfter !== undefined
      ? { outboxPoisonAfter: settings.poisonAfter }
      : {}),
    pdp,
    profiles: BUILTIN_PROFILES,
    ...(peers ? { communication: peers.communication } : {}),
    // With a shared database every replica is a worker and takes part in the outbox relay lease.
    ...(workerId
      ? { relay: { relayId: workerId }, runtime: { workerId } }
      : {}),
  });
  defineAgents(app);
  const state: HostState = { shuttingDown: false };
  const stop = app.start(settings.tickMs, {
    // One line per failed tick, no payloads: the loop itself goes on and readiness reports a stall.
    onError: (error) =>
      console.error(
        JSON.stringify({
          level: 'error',
          event: 'scheduler.tick',
          code: error.code,
          message: error.message,
        }),
      ),
  });
  const a2a = await a2aEndpoint(app, env, webhooks);
  const listener = hostRequestListener(
    a2a,
    healthHandler(app, state),
    peers?.receiver?.(app, state),
  );
  const server = createServer((req, res) => void listener(req, res));
  server.listen(settings.port);
  const stopCompaction = settings.compaction
    ? startCompaction(
        app,
        settings.compaction,
        env.AGENTROPY_TENANT ?? 'default',
      )
    : undefined;
  const shutdown = () => {
    stopCompaction?.();
    return shutdownHost({
      state,
      server,
      stop,
      app,
      drainMs: settings.drainMs,
      flush: otel.shutdown,
    });
  };
  process.once('SIGTERM', () => void shutdown());
  process.once('SIGINT', () => void shutdown());
  process.on('unhandledRejection', (reason) => {
    console.error(
      JSON.stringify({
        level: 'fatal',
        event: 'unhandledRejection',
        message: reason instanceof Error ? reason.message : String(reason),
      }),
    );
    process.exit(1);
  });
}

if (isMainModule(import.meta.url, process.argv[1])) void main();
