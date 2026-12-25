/**
 * Local single-process composition (M1, ADR-0017): wires the Store, registries, TaskService, runtime pool,
 * wake-ups, outbox relay, inbox, human actions, audit forwarding and the built-in capability provider, and
 * exposes the Agent v1 `AgentService` operations as one facade. Examples and embedding applications use this
 * instead of assembling the services by hand. Trusted principals are supplied by the embedding ingress.
 */
import { randomUUID } from 'node:crypto';
import {
  AgentropyError,
  digestOf,
  enforcePolicy,
  BUILTIN_PROFILES,
  CAPABILITY_CATALOG,
  METRICS,
  TASK_MACHINE,
  isTerminal,
  toAgentropyError,
  validateAgentDefinition,
  type Agent,
  type AgentDefinition,
  type AgentInstance,
  type AgentProfile,
  type AuditIntentWriter,
  type ConversationTurn,
  type HumanActionRequest,
  type HumanDecision,
  type InboxEntry,
  type InboxMarker,
  type PolicyDecisionPoint,
  type Store,
  type TaskEvent,
  type TaskHandle,
  type TaskSnapshot,
  type Telemetry,
  type CommunicationRouter,
  type ReasoningProvider,
  type WorkflowEngine,
  type ToolExecutor,
  type TrustedPrincipal,
  type DelegationRequest,
  type VersionedRef,
} from '@agentropy/core';
import {
  AuditForwarder,
  AuditService,
  type AuditAnchorSink,
  type AuditRetention,
} from './audit.js';
import type { EffectRecord, Journal } from './effects.js';
import {
  HumanActionService,
  humanActionOperationHandlers,
} from './human-actions.js';
import {
  InMemoryHandlerRegistry,
  InMemoryImplementationProviderRegistry,
  NativeImplementationProvider,
} from './implementation.js';
import {
  InboxProjector,
  InboxService,
  inboxOperationHandlers,
} from './inbox.js';
import { OutboxRelay, TaskEventStream, type FaultHook } from './outbox.js';
import { type InboxPreferences, type PriorityPolicy } from './priority.js';
import { resolveLimits, type RuntimeLimits } from './limits.js';
import type { QuotaResolver } from './quotas.js';
import {
  CachingPolicyDecisionPoint,
  recordPolicyInvalidation,
} from './policy-cache.js';
import { memoryOperationHandlers, type MemoryOptions } from './memory.js';
import { reasoningOperationHandlers } from './reasoning.js';
import { RemoteDelegationService, type RemoteSyncOptions } from './remote.js';
import {
  bridgeWorkflowCompletions,
  workflowOperationHandlers,
} from './workflow.js';
import {
  DefinitionRegistry,
  InstanceDirectory,
  type InstanceAudit,
} from './registry.js';
import { AgentRuntime, type RuntimeOptions } from './runtime.js';
import {
  TaskService,
  type GrantVerifier,
  type TaskRecord,
} from './task-service.js';
import {
  FileSystemSkillLoader,
  PinnedSkillAccess,
  type InMemorySkillRegistry,
} from './skills.js';
import {
  ToolUseCapability,
  type InMemoryToolRegistry,
  type ToolProviderRegistry,
} from './tools.js';
import {
  BuiltinCapabilityProvider,
  WakeupService,
  coreOperationHandlers,
  type OperationHandler,
} from './wakeups.js';

/** The largest delay a Node.js timer keeps; a longer one is shortened to 1 ms (FIX-086). */
const MAX_TIMER_MS = 2_147_483_647;

export interface LocalAppOptions {
  store: Store;
  /** Required: there is no implicit allow-all policy. */
  pdp: PolicyDecisionPoint;
  grants?: GrantVerifier;
  /** Sink for committed audit intents; without one they stay in the Store's `audit` collection. */
  audit?: AuditIntentWriter;
  /** Deployment audit retention and floor (ADR-0022 §4; default 365 days, floor 30). */
  auditRetention?: AuditRetention;
  /** Independently protected sink for audit chain anchors (ADR-0022 §7). */
  auditAnchors?: AuditAnchorSink;
  now?: () => string;
  profiles?: readonly AgentProfile[];
  /** Tool registry, providers and executor backing `tool-use.listTools` / `tool-use.call`. */
  tools?: {
    registry: InMemoryToolRegistry;
    providers: ToolProviderRegistry;
    executor: ToolExecutor;
  };
  /**
   * Skill registry (and loader, default `FileSystemSkillLoader`): definitions may then select `skills`, which are
   * pinned at acceptance and readable through `AgentContext.skills` (FEAT-041.1).
   */
  skills?: {
    registry: InMemorySkillRegistry;
    loader?: FileSystemSkillLoader;
  };
  /** Model provider behind `reasoning.complete` (bounded tools and budget), e.g. `openAICompatibleReasoning(…)`. */
  reasoning?: ReasoningProvider;
  /** Enables the reference `memory` capability (`remember`, `recall`, `forget`) on the store (FEAT-045). */
  memory?: MemoryOptions;
  /** Deterministic workflow engine behind `workflow.start` / `workflow.status`; completions wake waiting tasks. */
  workflow?: WorkflowEngine;
  /** Minimum time between polls of a workflow engine that implements `poll` (default 5 s). */
  workflowPollMs?: number;
  /** Extra built-in operation handlers, e.g. `complete` for `reasoning` backed by a model client. */
  operations?: Record<string, OperationHandler>;
  runtime?: Omit<
    RuntimeOptions,
    'tasks' | 'implementations' | 'capabilityProviders' | 'relay'
  >;
  /** Operational limits (D-05); validated at startup, see DEFAULT_LIMITS. */
  limits?: Partial<RuntimeLimits>;
  faults?: FaultHook;
  /** Spans and metrics (e.g. `openTelemetry({ api, tracer, meter })`); no-op by default. */
  telemetry?: Telemetry;
  /** Router for remote delegation targets (`target.remote`), with A2A or custom providers registered (FEAT-027.9). */
  communication?: {
    router: CommunicationRouter;
    /** Refresh pace of remote task projections (default 1 s after a change, doubling to 30 s when quiet). */
    sync?: RemoteSyncOptions;
    /** Longest one call to a remote peer may take (default 30 s); longer is `RemoteUnavailable` (FIX-053). */
    timeoutMs?: number;
  };
  /** Per-tenant quotas (M2-11): active tasks, accept rate, live instances. */
  quotas?: QuotaResolver;
  /** Relay leader lease, for several processes sharing one store (M2-06). */
  relay?: { relayId: string; leaseMs?: number };
  /** Give up on an outbox row after this many failed deliveries (default: never; see `OutboxRelayOptions.poisonAfter`). */
  outboxPoisonAfter?: number;
  /** Unconsumed events kept per subscription before back-pressure drops (default 1000). */
  mailboxLimit?: number;
  /** Briefing policy, per-user preferences and urgent push (M2-04). */
  inbox?: {
    policy?: PriorityPolicy;
    preferences?: (
      user: TrustedPrincipal,
    ) => InboxPreferences | Promise<InboxPreferences>;
    push?: (entry: InboxEntry) => Promise<boolean>;
  };
}

/**
 * State of the loop `LocalApp.start()` runs (FEAT-037.1). A tick that throws (a store outage, a bug) is counted
 * and reported, and the loop goes on; readiness probes read this to tell a live loop from a stalled one.
 */
export interface SchedulerStatus {
  /** True between `start()` and the returned stop function settling. */
  running: boolean;
  startedAt?: string;
  intervalMs?: number;
  /** When the last tick completed without error. */
  lastTickAt?: string;
  /** Ticks that failed since the last successful one. */
  consecutiveFailures: number;
  /** Errors v1 code of the last failed tick, cleared by the next successful one. */
  lastError?: string;
}

export interface LocalApp {
  readonly store: Store;
  readonly definitions: DefinitionRegistry;
  readonly instances: InstanceDirectory;
  readonly tasks: TaskService;
  readonly runtime: AgentRuntime;
  readonly wakeups: WakeupService;
  readonly inbox: InboxService;
  readonly human: HumanActionService;
  readonly relay: OutboxRelay;
  /** Hands committed audit intents to `audit`; present only when a sink is configured (FEAT-075). */
  readonly auditForwarder?: AuditForwarder;
  /** Tenant-scoped audit read and hash-chain verification (needs `audit:read` / `audit:verify`). */
  readonly auditLog: AuditService;
  /** The effective, validated limits this app runs with. */
  readonly limits: RuntimeLimits;

  /** Register a definition and, for `native-ts` implementations, its handler. */
  define(definition: AgentDefinition, handler?: Agent<never, unknown>): void;

  // AgentService (Agent v1)
  /** `trace.traceparent`: optional W3C context from the caller's request (sanitized; never authorization). */
  delegate<I>(
    request: DelegationRequest<I>,
    caller: TrustedPrincipal,
    trace?: { traceparent?: string },
  ): Promise<TaskHandle>;
  getTask(taskId: string, caller: TrustedPrincipal): Promise<TaskSnapshot>;
  listTasks(
    query: {
      instanceId?: string;
      status?: TaskSnapshot['status'][];
      cursor?: string;
      limit?: number;
      /** Newest task first (default oldest first); the cursor then continues towards older tasks (revision 13). */
      newestFirst?: boolean;
    },
    caller: TrustedPrincipal,
  ): Promise<{ tasks: TaskSnapshot[]; cursor: string; cursors: string[] }>;
  listInstances(
    caller: TrustedPrincipal,
    ownerId?: string,
  ): Promise<AgentInstance[]>;
  /** Owner-only: set the principals allowed to delegate to an instance (D-08). */
  shareInstance(
    instanceId: string,
    principalIds: string[],
    caller: TrustedPrincipal,
  ): Promise<AgentInstance>;
  /**
   * Audited upgrade or rollback of the definition version an instance uses for future tasks (FEAT-028.3). Accepted
   * tasks stay pinned to their snapshot. Policy action `agent:upgrade`.
   */
  upgradeInstance(
    instanceId: string,
    change: { version: string; expectedRevision: number },
    caller: TrustedPrincipal,
  ): Promise<AgentInstance>;
  /**
   * Trusted services: which versions of a definition are still referenced in the caller's tenant, by live instances
   * and by non-terminal tasks — a version can be removed once both counts are zero (D-07 retirement constraint).
   */
  versionsInUse(
    definitionId: string,
    caller: TrustedPrincipal,
  ): Promise<{ version: string; instances: number; activeTasks: number }[]>;
  /** Stop accepting new tasks; retire once the last task ends. */
  drainInstance(
    instanceId: string,
    caller: TrustedPrincipal,
  ): Promise<AgentInstance>;
  getTaskByIdempotencyKey(
    key: string,
    caller: TrustedPrincipal,
  ): Promise<TaskSnapshot>;
  getResult<O>(taskId: string, caller: TrustedPrincipal): Promise<O>;
  cancel(
    taskId: string,
    caller: TrustedPrincipal,
    reason?: string,
  ): Promise<TaskSnapshot>;
  /** Ends after the terminal event, or when `options.signal` aborts. */
  subscribe(
    taskId: string,
    caller: TrustedPrincipal,
    from?: { revision: number; sequence: number },
    options?: { signal?: AbortSignal },
  ): AsyncIterable<TaskEvent>;
  submitTurn(
    turn: ConversationTurn,
    caller: TrustedPrincipal,
  ): Promise<TaskHandle>;
  createInstance(
    req: { definition: VersionedRef; ownerId: string; idempotencyKey: string },
    caller: TrustedPrincipal,
  ): Promise<AgentInstance>;
  suspendInstance(
    instanceId: string,
    caller: TrustedPrincipal,
  ): Promise<AgentInstance>;
  resumeInstance(
    instanceId: string,
    caller: TrustedPrincipal,
  ): Promise<AgentInstance>;
  retireInstance(
    instanceId: string,
    caller: TrustedPrincipal,
    opts?: { force?: boolean },
  ): Promise<AgentInstance>;
  claimHumanAction(
    requestId: string,
    caller: TrustedPrincipal,
  ): Promise<HumanActionRequest>;
  releaseHumanAction(
    requestId: string,
    caller: TrustedPrincipal,
  ): Promise<HumanActionRequest>;
  getHumanAction(
    requestId: string,
    caller: TrustedPrincipal,
  ): Promise<HumanActionRequest>;
  provideHumanInput(
    decision: HumanDecision,
    caller: TrustedPrincipal,
  ): Promise<void>;
  listInbox(
    query: { cursor?: string; limit?: number },
    caller: TrustedPrincipal,
  ): Promise<{ entries: InboxEntry[]; cursor: string }>;
  markInbox(
    entryId: string,
    marker: InboxMarker,
    caller: TrustedPrincipal,
    presentedRevision?: number,
  ): Promise<void>;
  reauthorize(taskId: string, caller: TrustedPrincipal): Promise<void>;
  /**
   * D-20 revocation checkpoint (trusted services only): stop running work under a revoked grant, drop cached policy
   * decisions for it, and audit the revocation. Queued and future work is held by the dispatch gate.
   */
  revokeAuthority(
    grantRef: string,
    caller: TrustedPrincipal,
  ): Promise<{ signalled: string[]; invalidatedDecisions: number }>;
  /**
   * Committed effects of a visible task (journal entries), e.g. to plan an authorized compensation. Calls of tools with
   * an effect name their tool (FIX-101); what they returned stays in the journal.
   */
  listEffects(
    taskId: string,
    caller: TrustedPrincipal,
  ): Promise<
    { operation: string; stepKey?: string; toolId?: string; at: string }[]
  >;
  /**
   * Refreshes one open remote projection from its peer now (FEAT-048.2); true when it changed. For trusted host
   * code, such as the A2A push notification receiver after it authenticated a notification; not an AgentService
   * operation, and it takes no principal.
   */
  refreshRemote(taskId: string): Promise<boolean>;
  /** Operator compaction of consumed and expired runtime records (trusted services only). */
  compact(
    retainMs: number,
    caller: TrustedPrincipal,
  ): Promise<Awaited<ReturnType<WakeupService['compact']>>>;
  /** Operator reconciliation: re-project the inbox from committed events (trusted services only). */
  rebuildInbox(caller: TrustedPrincipal): Promise<{ created: number }>;

  /** Trusted event ingress (e.g. a price feed adapter); duplicate event IDs are ignored. */
  publishEvent(event: {
    eventId: string;
    source: string;
    tenantId: string;
    payload: unknown;
    traceparent?: string;
  }): Promise<boolean>;
  /** Poll wake-ups and run due work until nothing is left (bounded); for tests, examples and batch use. */
  runUntilIdle(maxRounds?: number): Promise<void>;
  /**
   * Periodic scheduler loop for a long-running process; returns a stop function that waits for the current tick
   * and the running executions and never rejects. A tick that throws is counted (`agentropy.scheduler.errors`),
   * handed to `options.onError` and does not stop the loop (FEAT-037.1). One tick runs at a time: an interval that
   * fires while a tick is still in flight is skipped, so slow ticks never queue behind each other (FIX-050).
   *
   * Leases are renewed on a timer of their own, every `options.heartbeatMs` (default a third of `leaseMs`; an integer
   * below `leaseMs`), from the start until the stop function has seen the last running execution settle. A tick held
   * up by a slow store, policy point, peer or sink, and a shutdown that waits for long work, therefore cannot let
   * another worker on the store recover an execution this one is still running (FIX-051). A failed heartbeat is
   * counted and handed to `options.onError` like a failed tick.
   *
   * The stop function waits for running executions without bound, or, with `{ drainMs }`, for at most that long
   * (FEAT-072): what is still running then is aborted and its lease expired, so another worker on the store resumes
   * it at once instead of after `leaseMs`, and the stop function settles. Use it where a process is killed after a
   * grace period (a pod's `terminationGracePeriodSeconds`). `intervalMs` is an integer in [1, 2^31-1]; a `drainMs`
   * above 2^31-1 ms (about 24.8 days, the longest delay a Node.js timer keeps) waits that long (FIX-086).
   */
  start(
    intervalMs?: number,
    options?: {
      onError?: (error: AgentropyError) => void;
      heartbeatMs?: number;
    },
  ): (options?: { drainMs?: number }) => Promise<void>;
  /** Snapshot of the loop's health: last successful tick, failures in a row, last error code. */
  schedulerStatus(): SchedulerStatus;
}

export function createLocalApp(o: LocalAppOptions): LocalApp {
  const { skills: _skills, ...runtimeLimitFields } = o.runtime ?? {};
  void _skills;
  const limits = resolveLimits({
    ...(runtimeLimitFields as Partial<RuntimeLimits>),
    ...(o.mailboxLimit ? { mailboxLimit: o.mailboxLimit } : {}),
    ...o.limits,
  });
  const now = o.now ?? (() => new Date().toISOString());
  const store = o.store;
  const definitions = new DefinitionRegistry(o.profiles ?? BUILTIN_PROFILES);
  const instances = new InstanceDirectory(
    definitions,
    store,
    () => `inst-${randomUUID()}`,
    o.quotas,
  );
  const handlers = new InMemoryHandlerRegistry();
  const implementations = new InMemoryImplementationProviderRegistry();
  implementations.register(new NativeImplementationProvider(handlers));
  const builtinContracts = CAPABILITY_CATALOG.map((c) => ({
    id: c.id,
    version: c.version,
    ...(c.id === 'durability' ? { level: store.durability } : {}),
  }));
  const tasks = new TaskService({
    store,
    definitions,
    instances,
    pdp: o.pdp,
    ...(o.grants ? { grants: o.grants } : {}),
    now,
    limits: {
      maxDepth: limits.maxDepth,
      maxFanOut: limits.maxFanOut,
      maxInputBytes: limits.maxInputBytes,
    },
    ...(o.faults ? { faults: o.faults } : {}),
    ...(o.telemetry ? { telemetry: o.telemetry } : {}),
    ...(o.quotas ? { quotas: o.quotas } : {}),
    acceptance: {
      contracts: CAPABILITY_CATALOG,
      profiles: o.profiles ?? BUILTIN_PROFILES,
      providers: [
        { id: 'builtin', version: '1.0.0', contracts: builtinContracts },
      ],
      runtimeDurability: store.durability,
      implementationProvider: (id, v) => implementations.find(id, v),
      // The stored lifecycle status, not this process's memory: another worker may have activated or revoked a
      // version (FIX-084).
      toolVersions: async (id) =>
        (await o.tools?.registry.refreshedVersions(id)) ?? [],
      toolProviderRegistered: (id, v) => o.tools?.providers.has(id, v) ?? false,
      skillVersions: async (id) =>
        (await o.skills?.registry.refreshedVersions(id)) ?? [],
      pdp: o.pdp,
      now,
    },
  });
  const wakeups = new WakeupService(tasks, instances, {
    mailboxLimit: limits.mailboxLimit,
    maxEventBytes: limits.maxEventBytes,
    // A failing sweep (workflow poll, remote sync, human-action expiry) goes to the same hook as other contained
    // failures of the pool (FIX-052).
    ...(o.runtime?.onError ? { onError: o.runtime.onError } : {}),
  });
  const inbox = new InboxService(tasks, {
    ...(o.inbox?.policy ? { policy: o.inbox.policy } : {}),
    ...(o.inbox?.preferences ? { preferences: o.inbox.preferences } : {}),
  });
  const projector = new InboxProjector(tasks, {
    ...(o.inbox?.policy ? { policy: o.inbox.policy } : {}),
    ...(o.inbox?.push ? { push: o.inbox.push } : {}),
  });
  const human = new HumanActionService(tasks, {
    maxPromptBytes: limits.maxPromptBytes,
  });
  wakeups.addSweep(() => human.sweep());
  const remote = o.communication
    ? new RemoteDelegationService({
        tasks,
        router: o.communication.router,
        ...(o.communication.sync ? { sync: o.communication.sync } : {}),
        ...(o.communication.timeoutMs !== undefined
          ? { timeoutMs: o.communication.timeoutMs }
          : {}),
        maxOutputBytes: limits.maxOutputBytes,
      })
    : undefined;
  // Remote projections refresh before wake-ups are evaluated, so a parent waiting on a remote child wakes promptly.
  // A network sweep: the scheduler loop starts it without waiting, so a slow peer cannot hold the tick (FIX-053).
  if (remote) wakeups.addSweep(() => remote.sync(), { background: true });
  const stream = new TaskEventStream(tasks);
  const relay = new OutboxRelay({
    store,
    consumers: [projector],
    // Subscription wake-ups are per process: with a relay lease every worker still wakes its own subscribers.
    localConsumers: [stream],
    ...(o.relay
      ? {
          relayId: o.relay.relayId,
          now,
          ...(o.relay.leaseMs ? { leaseMs: o.relay.leaseMs } : {}),
        }
      : {}),
    ...(o.outboxPoisonAfter ? { poisonAfter: o.outboxPoisonAfter } : {}),
    ...(o.telemetry ? { telemetry: o.telemetry, now } : {}),
    ...(o.faults ? { faults: o.faults } : {}),
  });
  const forwarder = o.audit
    ? new AuditForwarder({
        store,
        sink: o.audit,
        now,
        ...(o.telemetry ? { telemetry: o.telemetry } : {}),
        ...(o.faults ? { faults: o.faults } : {}),
      })
    : undefined;

  const journal: Journal = {
    store,
    now,
    report: (err) => runtime.report(err),
  };
  const toolHandlers: Record<string, OperationHandler> = o.tools
    ? {
        listTools: async (_input, ctx) =>
          new ToolUseCapability(
            o.tools!.executor,
            o.tools!.registry,
            (await taskOf(ctx.taskId)).snapshot.tools,
          ).listTools(),
        call: async (input, ctx) =>
          new ToolUseCapability(
            o.tools!.executor,
            o.tools!.registry,
            (await taskOf(ctx.taskId)).snapshot.tools,
            journal,
          ).call(input as { toolId: string; input: unknown }, {
            tenantId: ctx.tenantId,
            taskId: ctx.taskId,
            executionId: ctx.executionId,
            ...(ctx.activation !== undefined
              ? { activation: ctx.activation }
              : {}),
            principal: {
              id: ctx.principalId,
              type: 'agent',
              tenantId: ctx.tenantId,
              ...(ctx.delegatedAuthorityRef
                ? { delegatedAuthorityRef: ctx.delegatedAuthorityRef }
                : {}),
            },
            signal: ctx.signal,
            ...(ctx.idempotencyKey
              ? { idempotencyKey: ctx.idempotencyKey }
              : {}),
            ...(ctx.stepKey ? { stepKey: ctx.stepKey } : {}),
          }),
      }
    : {};
  function isRemote(taskId: string): boolean {
    return !!remote && taskId.includes(':');
  }
  function remoteOrFail(): RemoteDelegationService {
    if (!remote)
      throw new AgentropyError(
        'NoCompatibleRoute',
        'No communication router is configured for remote targets',
      );
    return remote;
  }
  /**
   * An instance lifecycle call (Security v1 revision 9): the caller's grant and a policy decision come first, so a
   * denied call changes nothing; the change then commits together with its audit intent (`instance.<verb>`).
   */
  async function governInstance<T>(
    caller: TrustedPrincipal,
    verb: 'create' | 'suspend' | 'resume' | 'retire' | 'drain' | 'share',
    resourceId: string | undefined,
    run: (audit: InstanceAudit) => Promise<T>,
    resourceType: 'agent-instance' | 'agent-definition' = 'agent-instance',
  ): Promise<T> {
    const action = `agent:${verb}`;
    await tasks.checkGrant(caller);
    await enforcePolicy(o.pdp, {
      principal: caller,
      action,
      resource: {
        type: resourceType,
        id: String(resourceId),
        tenantId: caller?.tenantId,
      },
    });
    return run((tx, change) =>
      tasks.audit(tx, caller, {
        type: `instance.${verb}`,
        action,
        resource: { type: 'agent-instance', id: change.instanceId },
        decision: 'allow',
        details: {
          ...(change.from ? { from: change.from } : {}),
          ...(change.to ? { to: change.to } : {}),
          ...(change.ownerId ? { ownerId: change.ownerId } : {}),
          ...(change.sharedWith !== undefined
            ? { sharedWith: change.sharedWith }
            : {}),
        },
      }),
    );
  }
  async function hasActiveTasks(instanceId: string): Promise<boolean> {
    return (
      await store.transaction((tx) =>
        tx.find<TaskRecord>('tasks', { where: { instanceId } }),
      )
    ).some((t) => !isTerminal(TASK_MACHINE, t.value.status));
  }
  async function taskOf(taskId: string): Promise<TaskRecord> {
    const doc = await store.transaction((tx) =>
      tx.get<TaskRecord>('tasks', taskId),
    );
    if (!doc) throw new AgentropyError('NotFound', 'Task not found');
    return doc.value;
  }

  const operations: Record<string, OperationHandler> = {
    ...coreOperationHandlers(tasks, wakeups, remote, journal),
    ...inboxOperationHandlers(tasks, inbox),
    ...humanActionOperationHandlers(human),
    ...toolHandlers,
    ...(o.reasoning
      ? reasoningOperationHandlers({
          tasks,
          provider: o.reasoning,
          ...(o.tools ? { tools: o.tools.registry } : {}),
        })
      : {}),
    ...(o.workflow ? workflowOperationHandlers(o.workflow, journal) : {}),
    ...(o.memory ? memoryOperationHandlers({ store, now, ...o.memory }) : {}),
  };
  const builtin = new BuiltinCapabilityProvider(
    { ...operations, ...o.operations },
    // What the host's own operations do, and whether that can be done twice, only the host knows.
    Object.keys(operations).filter((op) => !o.operations?.[op]),
  );
  const skillLoader =
    o.skills &&
    (o.skills.loader ?? new FileSystemSkillLoader(o.skills.registry));
  const runtime = new AgentRuntime({
    ...(o.skills && skillLoader
      ? {
          skills: (task: TaskRecord, signal: AbortSignal) =>
            new PinnedSkillAccess(
              skillLoader,
              o.skills!.registry,
              task.snapshot.skills,
              signal,
            ),
        }
      : {}),
    ...o.runtime,
    poolSize: limits.poolSize,
    leaseMs: limits.leaseMs,
    cancelGraceMs: limits.cancelGraceMs,
    maxActivationMs: limits.maxActivationMs,
    maxOutputBytes: limits.maxOutputBytes,
    keepExecutions: limits.keepExecutions,
    maxCheckpointBytes: limits.maxCheckpointBytes,
    pdpTimeoutMs: limits.pdpTimeoutMs,
    gateRetry: limits.gateRetry,
    tasks,
    implementations,
    capabilityProviders: new Map([[builtin.id, builtin]]),
    relay: {
      drain: async () =>
        (await relay.drain()) + ((await forwarder?.drain()) ?? 0),
    },
  });

  if (o.workflow) {
    bridgeWorkflowCompletions(o.workflow, (e) => wakeups.publish(e), {
      onError: (err) => runtime.report(err),
    });
    // Engines that cannot push are polled as a scheduler sweep, at most every workflowPollMs (FEAT-038.2).
    const engine = o.workflow;
    let lastPoll = -Infinity;
    if (engine.poll)
      wakeups.addSweep(
        async () => {
          const at = Date.parse(now());
          if (at - lastPoll < (o.workflowPollMs ?? 5_000)) return;
          lastPoll = at;
          await engine.poll!();
        },
        { background: true },
      );
  }
  const scheduler: SchedulerStatus = { running: false, consecutiveFailures: 0 };
  const app: LocalApp = {
    store,
    definitions,
    instances,
    tasks,
    runtime,
    wakeups,
    inbox,
    human,
    relay,
    ...(forwarder ? { auditForwarder: forwarder } : {}),
    auditLog: new AuditService({
      store,
      pdp: o.pdp,
      now,
      newId: () => tasks.newId('audit'),
      ...(o.auditRetention ? { retention: o.auditRetention } : {}),
      ...(o.auditAnchors ? { anchorSink: o.auditAnchors } : {}),
    }),
    limits,
    define(definition, handler) {
      const def = validateAgentDefinition(definition);
      if (def.implementation.providerId === 'native-ts') {
        if (!handler)
          throw new AgentropyError(
            'InvalidConfiguration',
            `Definition ${def.id}@${def.version} needs a native handler`,
          );
        handlers.register(def.implementation.artifact, handler as Agent);
      }
      definitions.register(def);
    },
    delegate: async (r, c, trace) =>
      r?.target?.remote
        ? remoteOrFail().delegate(r, c)
        : tasks.delegate(r, c, trace),
    getTask: async (id, c) =>
      isRemote(id)
        ? remoteOrFail().snapshot(await remoteOrFail().get(id, c))
        : tasks.getTask(id, c),
    listTasks: (q, c) => tasks.listTasks(q, c),
    listInstances: (c, ownerId) => instances.list(c, ownerId),
    drainInstance: (id, c) =>
      governInstance(c, 'drain', id, (audit) => instances.drain(id, c, audit)),
    async upgradeInstance(id, change, c) {
      await tasks.checkGrant(c);
      await enforcePolicy(o.pdp, {
        principal: c,
        action: 'agent:upgrade',
        resource: { type: 'agent-instance', id, tenantId: c?.tenantId },
      });
      return instances.upgrade(id, change, c, (tx, from, to) =>
        tasks.audit(tx, c, {
          type: 'instance.upgrade',
          action: 'agent:upgrade',
          resource: { type: 'agent-instance', id },
          decision: 'allow',
          details: { from: from.version, to: to.version, definition: to.id },
        }),
      );
    },
    async versionsInUse(definitionId, c) {
      if (c?.type !== 'service')
        throw new AgentropyError(
          'PermissionDenied',
          'Only trusted services can list version usage',
        );
      const usage = new Map<
        string,
        { instances: number; activeTasks: number }
      >();
      const bump = (v: string, k: 'instances' | 'activeTasks') => {
        const u = usage.get(v) ?? { instances: 0, activeTasks: 0 };
        u[k]++;
        usage.set(v, u);
      };
      await o.store.transaction(async (tx) => {
        for (const i of await tx.find<AgentInstance>('instances', {
          where: { tenantId: c.tenantId },
        }))
          if (
            i.value.definition.id === definitionId &&
            i.value.state !== 'retired'
          )
            bump(i.value.definition.version, 'instances');
        for (const t of await tx.find<TaskRecord>('tasks', {
          where: { tenantId: c.tenantId },
        }))
          if (
            t.value.snapshot.definition.id === definitionId &&
            !isTerminal(TASK_MACHINE, t.value.status)
          )
            bump(t.value.snapshot.definition.version, 'activeTasks');
      });
      return [...usage]
        .map(([version, u]) => ({ version, ...u }))
        .sort((a, b) => a.version.localeCompare(b.version));
    },
    shareInstance: (id, ids, c) =>
      governInstance(c, 'share', id, (audit) =>
        instances.share(id, ids, c, audit),
      ),
    getTaskByIdempotencyKey: (k, c) => tasks.getTaskByIdempotencyKey(k, c),
    getResult: async <O>(id: string, c: TrustedPrincipal): Promise<O> => {
      if (!isRemote(id)) return tasks.getResult<O>(id, c);
      const r = await remoteOrFail().get(id, c);
      if (r.status === 'completed') return r.output as O;
      if (r.status === 'failed')
        throw new AgentropyError(
          'TaskFailed',
          r.outcome?.message ?? 'Remote task failed',
        );
      if (r.status === 'cancelled')
        throw new AgentropyError('TaskCancelled', 'Remote task cancelled');
      throw new AgentropyError('NotReady', 'Remote task has not finished');
    },
    cancel: (id, c, reason) =>
      isRemote(id) ? remoteOrFail().cancel(id, c) : tasks.cancel(id, c, reason),
    subscribe: (id, c, from, options) =>
      stream.subscribe(id, c, from, options?.signal),
    submitTurn: (t, c) => tasks.submitTurn(t, c),
    createInstance: (req, c) =>
      governInstance(
        c,
        'create',
        req?.definition?.id,
        (audit) => instances.create(req, c, audit),
        'agent-definition',
      ),
    suspendInstance: (id, c) =>
      governInstance(c, 'suspend', id, (audit) =>
        instances.suspend(id, c, audit),
      ),
    resumeInstance: (id, c) =>
      governInstance(c, 'resume', id, (audit) =>
        instances.resume(id, c, audit),
      ),
    retireInstance: (id, c, opts = {}) =>
      governInstance(c, 'retire', id, (audit) =>
        instances.retire(id, c, {
          ...opts,
          audit,
          hasActiveTasks: () => hasActiveTasks(id),
        }),
      ),
    claimHumanAction: (id, c) => human.claim(id, c),
    releaseHumanAction: (id, c) => human.release(id, c),
    getHumanAction: (id, c) => human.get(id, c),
    provideHumanInput: (d, c) => human.decide(d, c),
    listInbox: (q, c) => inbox.list(q, c),
    markInbox: (id, m, c, rev) => inbox.mark(id, m, c, rev),
    reauthorize: (id, c) => tasks.reauthorize(id, c),
    async revokeAuthority(grantRef, caller) {
      if (caller?.type !== 'service')
        throw new AgentropyError(
          'PermissionDenied',
          'Revoking authority is an operator action',
        );
      const signalled = await runtime.revokeAuthority(
        grantRef,
        caller.tenantId,
      );
      const invalidatedDecisions =
        o.pdp instanceof CachingPolicyDecisionPoint
          ? o.pdp.invalidate({ tenantId: caller.tenantId, grantRef })
          : 0;
      await store.transaction(async (tx) => {
        // Other workers' shared decision caches drop the grant's decisions on their next sync (FEAT-033.1).
        await recordPolicyInvalidation(
          tx,
          tasks.newId('invalidation'),
          { tenantId: caller.tenantId, grantRef },
          now(),
        );
        await tasks.audit(tx, caller, {
          type: 'authority.revoke',
          action: 'grant:revoke',
          // The reference itself stays out of the audit trail; its digest identifies it.
          resource: { type: 'grant', id: digestOf(grantRef) },
          decision: 'allow',
          details: { signalled: signalled.length, invalidatedDecisions },
        });
      });
      return { signalled, invalidatedDecisions };
    },
    async listEffects(taskId, caller) {
      await tasks.visible(taskId, caller);
      const rows = await store.transaction((tx) =>
        tx.find<EffectRecord>('effects', {
          where: { taskId },
          orderBy: 'seq',
        }),
      );
      return rows.map(({ value: { operation, stepKey, toolId, at } }) => ({
        operation,
        ...(stepKey ? { stepKey } : {}),
        ...(toolId ? { toolId } : {}),
        at,
      }));
    },
    refreshRemote: (taskId) => remoteOrFail().refresh(taskId),
    async compact(retainMs, caller) {
      if (caller?.type !== 'service')
        throw new AgentropyError(
          'PermissionDenied',
          'Compaction is an operator action',
        );
      return wakeups.compact(retainMs);
    },
    async rebuildInbox(caller) {
      if (caller?.type !== 'service')
        throw new AgentropyError(
          'PermissionDenied',
          'Inbox rebuild is an operator action',
        );
      return { created: await projector.rebuild() };
    },
    publishEvent: (e) => wakeups.publish(e),
    async runUntilIdle(maxRounds = 20) {
      for (let i = 0; i < maxRounds; i++) {
        const fired = await wakeups.poll();
        await runtime.runUntilIdle();
        if (fired === 0 && runtime.activeCount === 0) {
          const again = await wakeups.poll();
          if (again === 0) return;
          await runtime.runUntilIdle();
        }
      }
    },
    schedulerStatus: () => ({ ...scheduler }),
    start(intervalMs = 250, options = {}) {
      // A Node.js timer shortens a delay above 2^31-1 ms to 1 ms (FIX-086): refuse such an interval instead of
      // running a busy loop.
      if (
        !Number.isInteger(intervalMs) ||
        intervalMs < 1 ||
        intervalMs > MAX_TIMER_MS
      )
        throw new AgentropyError(
          'InvalidConfiguration',
          `intervalMs must be an integer in [1, ${MAX_TIMER_MS}]`,
          { details: { field: 'intervalMs', value: String(intervalMs) } },
        );
      const heartbeatMs =
        options.heartbeatMs ?? Math.max(1, Math.floor(limits.leaseMs / 3));
      if (
        !Number.isInteger(heartbeatMs) ||
        heartbeatMs < 1 ||
        heartbeatMs >= limits.leaseMs
      )
        throw new AgentropyError(
          'InvalidConfiguration',
          `heartbeatMs must be an integer in [1, leaseMs=${limits.leaseMs})`,
          { details: { field: 'heartbeatMs', value: String(heartbeatMs) } },
        );
      let stopped = false;
      // The tick in flight, if any. An interval that finds one skips its turn: a tick slower than the interval must
      // not queue further ticks behind it (they would all run before `stop` settles) (FIX-050).
      let inFlight: Promise<void> | undefined;
      scheduler.running = true;
      scheduler.startedAt = now();
      scheduler.intervalMs = intervalMs;
      scheduler.consecutiveFailures = 0;
      delete scheduler.lastError;
      // One tick never rejects: a failing store or a bug in one tick is reported and the next interval starts a new
      // one, instead of the rejection escaping as an unhandled rejection.
      const failed = (err: unknown): AgentropyError => {
        const error = toAgentropyError(err);
        tasks.telemetry.count(METRICS.schedulerErrors, 1, {
          'agentropy.error.code': error.code,
        });
        try {
          options.onError?.(error);
        } catch {
          // A failing error hook must not take the loop down either.
        }
        return error;
      };
      const tick = async () => {
        try {
          await wakeups.poll({ detach: true });
          await runtime.tick();
          scheduler.lastTickAt = now();
          scheduler.consecutiveFailures = 0;
          delete scheduler.lastError;
        } catch (err) {
          runtime.noteOutage(err); // the poll fails first
          scheduler.consecutiveFailures++;
          scheduler.lastError = failed(err).code;
        }
      };
      // The lease heartbeat has its own timer (FIX-051): a tick may take longer than a lease (a slow sweep, drain or
      // policy decision), and after `stop` no tick runs at all while running executions are waited for. One renewal
      // at a time; nothing to do while the pool is empty.
      let beating: Promise<void> | undefined;
      const heartbeat = setInterval(() => {
        if (beating || runtime.activeCount === 0) return;
        beating = runtime
          .renewLeases()
          .then(
            () => undefined,
            (err: unknown) => void failed(err),
          )
          .finally(() => {
            beating = undefined;
          });
      }, heartbeatMs);
      const timer = setInterval(() => {
        if (stopped || inFlight) return;
        inFlight = tick().finally(() => {
          inFlight = undefined;
        });
      }, intervalMs);
      return async (stop: { drainMs?: number } = {}) => {
        stopped = true;
        clearInterval(timer);
        await inFlight;
        await wakeups.settle(); // background sweeps in flight (bounded by their own timeouts)
        if (stop.drainMs === undefined) await runtime.idle();
        else {
          // The heartbeat keeps the leases alive while the executions are given their time.
          let bound: NodeJS.Timeout | undefined;
          const settled = await Promise.race([
            runtime.idle().then(() => true),
            new Promise<boolean>((r) => {
              // A longer drain than a timer keeps is the longest one it does keep, not 1 ms (FIX-086).
              bound = setTimeout(
                () => r(false),
                Math.min(Math.max(0, stop.drainMs!), MAX_TIMER_MS),
              );
              bound.unref?.();
            }),
          ]);
          clearTimeout(bound);
          if (!settled) {
            // No renewal may follow the expiry: stop the heartbeat first, then hand the executions over.
            clearInterval(heartbeat);
            await beating;
            await runtime.handOver();
          }
        }
        clearInterval(heartbeat);
        await beating;
        scheduler.running = false;
      };
    },
  };
  return app;
}
