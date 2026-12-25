# Agentropy Capability Contract v1.0 — revision 18

**Status:** Accepted for M1 implementation (2026-11-05). The catalog, profiles and resolver live in `packages/core`; behavior is claimed only where an executable test exists. **Errors:** [Errors v1](errors-v1.md).

## Revision history

| Rev | Date | Change |
|---|---|---|
| 1 | 2026-11-04 | Initial baseline |
| 2 | 2026-11-04 | Design review: canonical capability ID catalog; guarantees modelled once (as `kind: "guarantee"` selections with levels); operation `effect` classification and step keys; `task-execution` and `messaging` removed as capabilities; profile table reconciled with [capabilities](../capabilities.md) |
| 3 | 2026-11-04 | Re-review: `reasoning`/`tool-use` usable in POC with fake providers; operation I/O for `delegate`, `notify`, `requestAction`, `subscribe`, `briefing`; durable event subscriptions |
| 4 | 2026-11-04 | Align TaskAgent required `durable-execution` guarantee with accepted ADR-0019; no downgrade to `durable-acceptance` |
| 5 | 2026-11-04 | Document effective config hierarchy, non-weakening security floors and acceptance-time snapshots |
| 6 | 2026-11-05 | Readiness closure: title/revision corrected (header said revision 2); `generic` profile added (was in Agent v1's `AgentProfileId` but missing here); `tool-use` operation I/O bound to [Tool v1](tool-v1.md); missing step key mapped to `SchemaViolation`; unknown capability ID mapped to `CapabilityUnavailable`; tool/skill/implementation resolution steps appended |
| 7 | 2026-11-05 | Implementation (FEAT-019/020): `CapabilityInvocationContext` carries the handler's `stepKey` beside the derived idempotency key; `notification.notify` and `human-input.requestAction` are platform-internal journaled effects (effect, journal entry and outbox event in one transaction; a replayed step returns the original result); a repeated `dedupeKey` from the same owner revises one inbox entry instead of adding one; `conversation.briefing` is refused (`PermissionDenied`) for a turn not submitted by the inbox owner |
| 8 | 2026-11-05 | FEAT-027.2: `conversation.briefing` applies the delivery policy (interrupts first; entries below the user's threshold are on-demand unless policy-floored) and returns `onDemand` with the count left unpresented; entry `severity` is the effective (floored) severity |
| 9 | 2026-11-05 | FEAT-027.6: `CapabilityInvocationContext.traceparent` carries the capability span's W3C context to providers (correlation only; see [Observability v1](observability-v1.md)) |
| 10 | 2026-11-05 | TASK-026.5 (N-02): new `isolation` guarantee with levels `logical` < `process` < `sandbox`; the local runtime provides `logical`, so a definition requiring more is refused with `GuaranteeUnavailable` |
| 11 | 2026-11-05 | FEAT-027.5: `ReasoningProvider` and `WorkflowEngine` SPIs. `reasoning.complete` `{ prompt? , system?, messages?, maxTokens?, temperature?, tools?: toolId[] }` → `{ text, toolCalls?: { toolId, input }[], usage, model }`; only snapshot-pinned tools may be offered and proposed calls are never executed by the capability; task `budget.maxCostUnits` counts model tokens (`BudgetExceeded`, `maxTokens` capped to the remainder). `workflow.start` `{ workflow, input }` is idempotent per step key; completion arrives as a `workflow` event `{ runId, state, output?, code? }`; `workflow.status` `{ runId }` |
| 12 | 2026-11-06 | FEAT-028.5: `human-input.requestAction` approvals take `requiredApprovals?` (1–5 distinct agreeing approvers) and `allowSelfApproval?` (default false: the delegator cannot approve) |
| 13 | 2026-11-07 | FEAT-035.3: `reasoning.complete` accepts `route?: { zone?, dataClass?, tier?, latency? }` (plain identifiers set by calling code; other values are dropped) as hints for a routing `ReasoningProvider`; a plain provider ignores them. FEAT-041.3: the call's tokens are reserved against `budget.maxCostUnits` before the model is asked and settled after, so concurrent calls cannot overspend |
| 14 | 2026-11-11 | FEAT-045.1: the `memory` capability gets operation I/O and a behaviour contract — `remember` `{ key?, text, tags?, ttlMs? }` and `recall` `{ key?, tag?, query?, limit? }`, entries scoped to tenant and acting principal, bounded, retained by TTL and removed by `compact()`; see [Memory provider](#memory-provider-feat-045) |
| 15 | 2026-11-14 | FEAT-071 (review N-23): the built-in operations that take fields declare an `inputSchema` (`delegation.delegate`, `getTask` and `cancel`, `event-handling.subscribe` and `unsubscribe`, `scheduling.nextOccurrence`, `reasoning.complete` with an integer `maxTokens` of at least 1, `tool-use.call`, `workflow.start` and `status`), and the runtime validates an invocation's input against its operation's `inputSchema` after the policy decision and before the provider runs: a malformed input fails the call with `SchemaViolation`, which is not retried. Operations that tolerate any input (and those a provider validates itself, such as `notification.notify` and `human-input.requestAction`) keep `inputSchema: true` |
| 16 | 2026-11-20 | FIX-084: `reasoning.complete` reads each offered tool's lifecycle status as the store has it ([Tool v1](tool-v1.md) revision 8) and fails the call with `PermissionDenied` (details `status`) before the model is asked when a pinned tool is no longer `active` (suspended or revoked since acceptance, on any worker), instead of offering a tool whose call would be refused |
| 17 | 2026-12-25 | FIX-101, FIX-102, FIX-103: a provider declares which of its operations the runtime may make again when the store was away during the call (`CapabilityProvider.repeatable`; none unless it says so, see [Calls while the store is away](#calls-while-the-store-is-away-revision-17)). `CapabilityInvocationContext` carries `activation` and `callId`; its `stepKey` and `traceparent`, which were there before, are now listed. `tool-use.call` of a tool with an effect gives the recorded output of a step that has been done, `delegation.cancel` of a cancelled child answers with the child, and an attempt that fails gives back what `conversation.briefing` marked ([Agent v1](agent-v1.md#idempotent-side-effects) revision 18). The tokens of a `reasoning.complete` are counted once, also when the store is away during the call |
| 18 | 2026-12-25 | FEAT-110: `memory.forget` `{ key?, tag? }` removes entries of the acting principal at once and for good; until now an agent could only overwrite an entry or wait for its TTL ([Memory provider](#memory-provider-feat-045)). Its permission is `memory:forget`. The version of the capability stays 1.0.0: nothing that was there has changed |

## Classification

- **Behavior capabilities** expose callable operations to handlers (delegation, tools, model, memory, …).
- **Guarantees** are runtime/provider obligations (durability). A declared guarantee must be verifiable by a conformance test.
- **Policies** constrain actions (autonomy level, allowed targets/tools, scope, budget, approval, limits). Policy is referenced by `policyRef`, never a provider plugin.
- **Platform obligations** (identity validation, audit, telemetry, the handler contract itself) always apply and are not capabilities.

## Canonical capability catalog (v1)

IDs below are the only valid capability IDs in v1. Other documents must use these spellings.

| ID | Kind | Purpose | Key operations (effect) | Phase |
|---|---|---|---|---|
| `conversation` | behavior | Multi-turn session I/O for user-facing agents | `reply` (internal), `briefing` (read) | POC |
| `session-context` | behavior | Session-scoped context store | `get` (read), `put` (internal) | POC |
| `delegation` | behavior | Create, query, cancel and wait on child tasks | `delegate` (external, step key), `getTask` (read), `cancel` (external) | POC |
| `notification` | behavior | Create user-facing inbox entries with priority | `notify` (external, step key) | POC |
| `event-handling` | behavior | Durable per-task subscriptions with an event mailbox ([runtime contract](../runtime-contract.md#event-subscriptions-no-lost-events-between-activations)) | `subscribe` / `unsubscribe` (internal, step key) | POC |
| `scheduling` | behavior | Timer and cron wake-ups | used via `WakeupRequest`; `nextOccurrence` (read) | POC |
| `human-input` | behavior | Create typed HumanActionRequests | `requestAction` (external, step key) | POC |
| `tool-use` | behavior | Invoke approved tools (incl. MCP) | `listTools` (read), `call` (external, step key) | POC (fake provider); real/MCP M2 |
| `reasoning` | behavior | Model calls bounded by budget/policy | `complete` (read*), `plan` (read*) | POC (fake provider); real M2 |
| `memory` | behavior | Durable agent knowledge with retention | `recall` (read), `remember` (internal), `forget` (internal) | Reference provider on the Store port ([below](#memory-provider-feat-045)) |
| `workflow` | behavior | Start/await a deterministic workflow on a provider | `start` (external, step key), `status` (read) | M2 |
| `durability` | guarantee | Survival semantics: `none` \| `durable-acceptance` \| `durable-execution` | — | POC |
| `isolation` | guarantee | Execution isolation: `logical` \| `process` \| `sandbox` | — | M2 (`logical` only) |

\* Model calls are `read` for idempotency purposes (no external effect) but **are** metered against budget.

Removed or merged in rev 2:
- `task-execution` — every agent handles tasks; this is the handler contract, not a capability.
- `task-tracking` — merged into `delegation` (`getTask`, child-task wake-ups).
- `inbound-message`, `messaging` — inbound delivery is the platform's job (AgentService); outbound user messages use `notification`.
- `progress-reporting` — platform obligation via `context.progress`.
- `monitoring` — **open question (Q-03)**: a monitoring agent is currently expressible as `event-handling` + `scheduling` + `durability` + a handler that compares state across activations. Kept as a **profile**, not a capability, until a distinct operation set is identified.

## Contract types (normative conceptual shape)

```ts
export type CapabilityId = string;
export type CapabilityVersion = string;           // SemVer

export interface CapabilityContract {
  id: CapabilityId;
  version: CapabilityVersion;
  kind: "behavior" | "guarantee";
  configSchema: JsonSchema;
  dependencies: CapabilityRequirement[];
  conflicts?: CapabilityRequirement[];
  operations: OperationContract[];                // empty for guarantees
  levels?: string[];                              // guarantees only, ordered weakest -> strongest
}

export interface OperationContract {
  name: string;
  inputSchema: JsonSchema;
  outputSchema?: JsonSchema;
  permission: string;                             // e.g. "delegation:delegate"
  effect: "read" | "internal" | "external";       // external => stepKey required
}

export interface CapabilityRequirement { id: CapabilityId; versionRange: string; }

export interface CapabilitySelection {
  id: CapabilityId;
  versionRange: string;
  config?: Record<string, unknown>;
  providerId?: string;
  level?: string;                                 // guarantees only, minimum level
  remove?: boolean;                               // definition-level removal of a profile default
}

export interface CapabilityBinding {
  id: CapabilityId;
  version: CapabilityVersion;                     // exact
  providerId: string;
  providerVersion: string;
  config: Record<string, unknown>;
  level?: string;                                 // guarantees: level actually provided
}

export interface AgentProfile {
  id: string;
  version: string;
  required: CapabilitySelection[];
  defaults: CapabilitySelection[];
  optional: CapabilityRequirement[];
}

/** Extra guarantees a definition needs beyond its profile; merged into the same selection set. */
export interface RuntimeRequirements { guarantees: CapabilitySelection[]; }

export interface EffectiveCapabilitySnapshot {
  snapshotId: string;
  bindings: CapabilityBinding[];
  policyRef: { id: string; version: string };
  resolvedAt: string;
}

export interface CapabilityProvider {
  readonly id: string;
  readonly version: string;
  readonly contracts: { id: CapabilityId; version: CapabilityVersion; level?: string }[];
  repeatable?(operation: string): boolean;        // rev 17: see "Calls while the store is away"
  invoke<I, O>(operation: string, input: I, context: CapabilityInvocationContext): Promise<O>;
}

export interface CapabilityInvocationContext {
  tenantId: string;
  taskId: string;
  executionId: string;
  activation?: number;          // rev 17: the same for every attempt at it
  principalId: string;
  delegatedAuthorityRef?: string;
  idempotencyKey?: string;      // derived by the runtime from stepKey; present for external ops
  stepKey?: string;             // as the handler gave it
  callId?: string;              // rev 17: names one call of the handler, also when the runtime makes it again
  traceparent?: string;         // W3C trace context of the call; never authorization
  signal: AbortSignal;
}

export interface CapabilityAccess {
  invoke<I, O>(
    capabilityId: CapabilityId,
    operation: string,
    input: I,
    options?: { stepKey?: string }
  ): Promise<O>;
}
```

`supports()` from rev 1 is replaced by the static `contracts` declaration so resolution is data-driven and testable without calling the provider.

### Calls while the store is away (revision 17)

While the store cannot answer, the runtime makes a handler's call again, after 50 ms and then at growing intervals of at most 1 s, until the store is back or the handler's signal fires ([runtime contract](../runtime-contract.md) revision 14). It repeats the call as a whole, with the checks of the grant and of the policy, and only if

- the failure is the store's own, which its adapter says with `kind: "store"` ([Errors v1](errors-v1.md#contract-error-mapping-revision-2)); and
- the provider declares the operation `repeatable`. It promises that two calls with the same `callId`, the first of which may have got any distance, have the effect and the result of one.

Any other failure goes to the handler. The built-in operations are repeatable. One that a host puts in their place with `createLocalApp({ operations })` is not, because only the host knows what it does. For the same reason `tool-use.call` does not ask a tool executor of the host's own a second time: what its `invoke` throws goes to the handler, whichever store has failed.

### Operation I/O for POC capabilities

| Operation | Input | Output |
|---|---|---|
| `delegation.delegate` | `DelegateInput` ([Agent v1](agent-v1.md)) | `TaskHandle` |
| `delegation.getTask` | `{ taskId }` (own children only) | `TaskSnapshot` |
| `delegation.cancel` | `{ taskId, reason? }` | `TaskSnapshot`, also of a child that is already cancelled (rev 17) |
| `notification.notify` | `{ severity: "critical" \| "high" \| "normal" \| "low"; title: string; body: string; dedupeKey?: string }` | `{ entryId }` — writes an outbox `notificationCreated` event in the same transaction ([messaging](../messaging-contract.md)) |
| `human-input.requestAction` | `{ kind, prompt, inputSchema, assignees, dueAt?, onExpiry, requiredApprovals?, allowSelfApproval? }` (last two: approvals only, rev 12) | `{ requestId, dueAt? }` |
| `event-handling.subscribe` | `{ source: string; filter?: unknown }` | `{ subscription: string }` |
| `conversation.briefing` | `{ sessionId, limit? }` | `{ entries: InboxEntry[]; onDemand: number }` (marks returned entries `presented`, unless the attempt fails (rev 17); delivery policy per [human actions](../human-actions.md#shared-effective-priority-proposed-formula); only for turns the inbox owner submitted) |
| `conversation.reply` | `{ sessionId, text }` | `{ messageId }` |
| `session-context.get` / `put` | `{ sessionId, key }` / `{ sessionId, key, value }` | `{ value? }` / `{}` |
| `tool-use.listTools` | `{}` | `{ tools: ToolDescriptor[] }` — only the task's pinned tools ([Tool v1](tool-v1.md)) |
| `memory.remember` | `{ key?: string; text: string; tags?: string[]; ttlMs?: number }` (a step key is required when `key` is omitted) | `{ key: string; replaced: boolean }` |
| `memory.recall` | `{ key?: string; tag?: string; query?: string; limit?: number }` | `{ entries: { key, text, tags, rememberedAt, expiresAt? }[] }` |
| `memory.forget` | `{ key?: string; tag?: string }` (at least one) (rev 18) | `{ forgotten: number }` |
| `tool-use.call` | `{ toolId: string; input: unknown }` (step key required for every tool; a `read` tool is called each time all the same) | `{ output: unknown }` via `ToolExecutor`; the recorded output for a step with an effect that has been done (rev 17) |

### Memory provider (FEAT-045)

Status: implemented by `memoryOperationHandlers` (`packages/runtime/src/memory.ts`, enabled with `createLocalApp({ memory: { maxEntries?, defaultTtlMs? } })`) and tested in `packages/testkit/test/memory.test.ts`: round trip by key, tag and query, replace by key, forget by key and tag, step-key derived keys, every bound, TTL and compaction, and isolation between tenants and principals.

- **Scope.** An entry belongs to a tenant and to the principal that wrote it (the acting identity of the invocation: for an agent's own task its instance identity). Another tenant, and another principal in the same tenant, never sees it; a child task has its own identity and shares nothing. Sharing between agents is not part of v1.
- **`remember`.** `key` is 1–128 characters of `[A-Za-z0-9._:/-]`; without one the key is derived from the step key, so a replayed step stores once (no key and no step key is `SchemaViolation`). The same key replaces the entry (`replaced: true`), which makes the operation idempotent. `text` is a non-empty string of at most 8 KiB (UTF-8 bytes); `tags` are at most 8, each 1–64 characters of `[a-z0-9._:-]`; `ttlMs` is a positive integer, defaulting to the provider's `defaultTtlMs` (none: the entry is durable). A new key beyond `maxEntries` (default 1,000 per tenant and principal) is `QuotaExceeded`; replacing does not count. Anything else outside these bounds is `SchemaViolation`.
- **`recall`.** The filters combine with AND: `key` exact, `tag` a member of the entry's tags, `query` a case-insensitive substring of the text. Results are ordered newest `rememberedAt` first, ties by key, and `limit` is 1–20 (default 5). Nothing matching is an empty list, not an error. Matching is by identifier and substring only: no embeddings and no ranking beyond the order above; a semantic provider is a different provider of the same capability.
- **Retention.** An expired entry is invisible at once and removed by `compact()` (`CompactionResult.memories`). Otherwise an entry stays until it is overwritten or forgotten.
- **`forget` (revision 18).** Removes the entries of the acting principal that match `key` (exact) and `tag` (a member of the entry's tags); with both, an entry must match both. At least one is needed, and any other field is `SchemaViolation`, so that a misspelled filter does not remove more than was meant. There is no way to remove everything in one call; a tag that groups entries, by the person they are about, say, makes them easy to forget together. Matching entries that have expired are removed too. `forgotten` is the number of entries that the agent could still see; it is 0, not an error, when nothing matches. The operation acts at every call, also under a step key that has been used: when it returns, no matching entry is left. A retry, or a call that the runtime makes again after an outage, therefore answers 0 for what the first one has removed, and it also removes what another task of the agent has remembered under that key or tag meanwhile. Only the entry goes: text that a task has recalled stays in that task's outputs and checkpoints until the task is [compacted](../operations.md#retention-and-compaction), and backups of the database keep what they hold.
- **Untrusted content.** Recalled text was written by earlier tasks and can carry instructions aimed at a model; the provider never interprets it, and handlers must treat it as data when composing prompts. Entries are stored at rest like task inputs, with the same protection of the store.

**Provider execution:** `CapabilityAccess` is runtime-created per Execution and exposes only resolved, authorized bindings. Secrets are resolved at trusted boundaries and never appear in config snapshots.

## Guarantees

Durability is expressed exactly once: as a `kind: "guarantee"` selection with a minimum `level`, either in the profile or in `runtimeRequirements.guarantees`. The effective requirement is the strongest level requested. Resolution fails with `GuaranteeUnavailable` if the bound runtime offers a weaker level. Level semantics are defined in the [runtime contract](../runtime-contract.md#durability-levels).

## Profile defaults (v1)

| Profile | Required | Defaults | Optional examples |
|---|---|---|---|
| conversational | `conversation`, `session-context` | `delegation`, `durability: durable-acceptance` | `memory`, `tool-use`, `reasoning` |
| task | `durability: durable-execution` | `notification` | `scheduling`, `event-handling`, `workflow`, `reasoning`, `human-input`, `tool-use`, `delegation` |
| monitoring | `event-handling`, `durability: durable-execution` | `scheduling`, `notification` | `delegation`, `reasoning` |
| coordinator | `delegation`, `durability: durable-execution` | `notification` | `conversation`, `workflow`, `reasoning` |
| specialist | — | `tool-use` | `reasoning`, `memory`, `conversation`, `durability` |
| generic | — | — | any catalog capability; for deterministic/custom agents with no profile behavior |

Rationale: TaskAgent must preserve resumable execution state even without scheduling (accepted in ADR-0019). Coordinators and monitoring profiles also require `durable-execution` because they wait across activations; scheduling remains optional for task agents. A lightweight ephemeral helper uses a specialist/custom profile, not a downgraded task profile. `inbound-message`/`progress-reporting` are platform obligations.

## Effective configuration precedence and security floors (ADR-0019)

Effective ordinary configuration is resolved **framework → agent profile → agent definition → agent instance**; a nearer authorized setting can override a farther default. This applies to provider binding preferences and documented non-security timeout/retry/resource policies, but **does not weaken mandatory guarantees, required capabilities, tenant limits or higher-trust security floors**.

- A definition/instance cannot remove a profile `required` capability, reduce a `durability` minimum, increase an inherited authorization scope, bypass an approval or expand tenant access. Reject invalid configuration; do not silently downgrade.
- At **task acceptance**, pin immutable definition/profile/capability/provider/build versions and an effective, redacted configuration snapshot. Never copy credentials or bearer tokens into the snapshot.
- On **every protected operation**, re-evaluate current authorization, grant expiry/revocation and applicable non-weakening policy floors; snapshot pinning preserves deterministic execution settings, **not** perpetual permission.
- Runtime policy changes and version migration need explicit authorized handling and audit. Incompatible checkpoint/provider migration must fail explicitly rather than switching the accepted route or handler version.
- Exact config property schema, policy exception approval and dynamic update mechanisms remain implementation/conformance design, not implied by the simple precedence rule.

## Resolution algorithm (authoritative ordering)

1. Load exact immutable profile and definition versions; validate schemas.
2. Start with profile `required` + `defaults`; apply definition, then instance, additions and `remove` entries. Removing a `required` capability fails `InvalidConfiguration`; removing a default needs policy permission.
3. Expand dependencies transitively; detect cycles, conflicts, version incompatibility and contradictory duplicate selections.
4. Resolve ranges to exact contract versions and providers (explicit `providerId` wins; otherwise the deployment's configured default; ambiguity is an error, not a pick); validate config schemas.
5. Validate guarantee levels against the actual runtime/provider.
6. Intersect requested permissions with principal/tenant policy; reject escalation.
7. Persist an immutable `EffectiveCapabilitySnapshot` and reference it from the task at acceptance.
8. At each invocation: operation exists, binding present, authority still valid, `stepKey` present for `external` effects, guarantee still holds. Fail explicitly otherwise.
9. After step 5, resolve the implementation ([Agent Implementation v1](agent-implementation-v1.md)), then tool selections ([Tool v1](tool-v1.md)), then skill selections and their declared dependencies ([Skill v1](skill-v1.md)); record omitted optional selections. The combined result is the task's `AcceptanceSnapshot` ([Agent v1](agent-v1.md#acceptance-snapshot-revision-7)).

**Typed failures:** unknown capability ID → `CapabilityUnavailable` (`reason: "unknown"`); removing a required capability, contradictory duplicates, dependency cycle or conflict → `InvalidConfiguration`; no satisfying contract version or no provider → `CapabilityUnavailable`; ambiguous provider → `CapabilityUnavailable` (`reason: "ambiguous"`); config schema violation → `InvalidConfiguration`; weaker guarantee level → `GuaranteeUnavailable`; invocation of a capability absent from the snapshot → `CapabilityNotDeclared`; unknown operation → `UnsupportedOperation`; missing `stepKey` on an external operation → `SchemaViolation` (`reason: "missingStepKey"`).

## Compatibility rules

- SemVer: incompatible operation/schema changes require a new major version.
- Ranges are authoring conveniences; accepted tasks pin exact versions.
- Replay compatibility of runtime adapters is tested independently of SemVer.
- Capability changes affect future tasks unless a documented migration updates an in-flight task.

## Required conformance checks

Required/default/optional merge; required-removal denial; dependency cycle and conflict; version resolution; ambiguous provider; missing provider; invalid config; permission reduction; unsupported operation; missing step key on external op; stale authority; guarantee level mismatch; pinning; tenant isolation; deterministic offline providers. A provider that cannot honor a required guarantee cannot be bound.
