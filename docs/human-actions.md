# Human actions, priority and proactive inbox policy

**Status:** proposed architecture detail adapted from langgraph-flows' human input, shared priority and user-inbox patterns. Agentropy retains an agent-to-agent task model.

## HumanActionRequest

A request for approval, rejection, text, form or other typed input is created by an authoritative task runtime, not inferred from assistant prose. Minimum fields: `requestId`, `taskId`, `agentInstanceId`, `kind`, `prompt`, `inputSchema`, `assignees/eligibleRoles`, `dueAt`, `revision`, `requestedBy`, `status` and `idempotencyKey` for decisions. Actor identity is resolved by trusted services.

Lifecycle: `pending -> claimed -> resolved | expired | revoked`, `pending -> resolved | expired | revoked`, and `claimed -> pending` when a claim is released or its claim timeout passes. Both state and assignment may change between presentation and response. The runtime contract lists this lifecycle alongside the others.

```ts
interface HumanActionRequest {
  requestId: string;
  taskId: string;
  agentInstanceId: string;
  kind: "approval" | "choice" | "text" | "form";
  prompt: string;                    // rendered by the platform, never trusted as instructions
  inputSchema: JsonSchema;           // approval = { decision: "approve" | "reject", comment? }
  assignees: { principalIds?: string[]; roles?: string[] };
  dueAt?: string;
  onExpiry: "resume" | "fail-task";  // the ONLY expiry setting for an awaited action (see below)
  status: "pending" | "claimed" | "resolved" | "expired" | "revoked";
  claimedBy?: string;
  revision: number;
}

interface HumanDecision {
  requestId: string;
  expectedRevision: number;          // the revision the user saw; mismatch -> StaleRevision
  input: unknown;                    // validated against inputSchema
  idempotencyKey: string;
}
```

### Expiry (single mechanism)

A handler awaits a request with the wake-up condition `{ kind: "human-action", requestId }` and **no** `timeoutAt` of its own; the request's `dueAt` is the timeout. On expiry the request moves to `expired` and, if a task is waiting on it: `onExpiry: "fail-task"` → task T9 `failed`; `onExpiry: "resume"` → task resumes with `wakeReason { kind: "human-action", outcome: "expired" }`. A `timeoutAt` on the same `WakeupRequest` is rejected (`SchemaViolation`) to keep one source of truth.

### Claims

`claimHumanAction` sets `claimedBy` (claim timeout: runtime setting, default 15 min); `releaseHumanAction` or claim timeout returns it to `pending`. Only the claimant may decide a claimed request; anyone eligible may decide a `pending` one.

### Separation of duties and dual control (FEAT-028.5, [ADR-0030](adr/0030-hardening-and-d24-decisions.md))

For `kind: "approval"`, the principal who delegated the task cannot decide the request (`NotAssignee`, `details.reason: "selfApproval"`) unless the request sets `allowSelfApproval: true`. `requiredApprovals: N` (1–5, approvals only) resolves the request only when N distinct eligible principals submit the same input; a repeat by the same principal counts once, a differing input is recorded and the request stays `pending` (a partial approval also releases the approver's claim). Each partial approval writes a `human-action.approve-partial` audit event with the agreeing count. Verified by `packages/testkit/test/hardening.test.ts`.

### Inbox entry shape

```ts
interface InboxEntry {
  entryId: string;
  userId: string;
  tenantId: string;
  source: { eventId: string; taskId: string; type: "notificationCreated" | "humanActionRequested" | "taskCompleted" | "taskFailed" };
  agentInstanceId: string;
  severity: "critical" | "high" | "normal" | "low";
  title: string;
  body?: string;
  actionRequestId?: string;
  revision: number;              // bumps when the underlying item changes (e.g. request revision)
  markers: { deliveredAt?: string; presentedAt?: string; presentedRevision?: number;
             readAt?: string; acknowledgedAt?: string; resolvedAt?: string };
}
```

## Authoritative completion

1. Inbox or UI performs convenience validation and displays current state.
2. On submit, the service authenticates the user and forwards the precise request ID plus idempotency key to the authoritative runtime.
3. Runtime atomically verifies task waiting state, action revision, deadline, claim, assignee, delegated scope and input schema.
4. Duplicate identical requests return the original result; conflicting decisions or changed assignment fail explicitly.
5. Runtime emits a committed change event. Only then does the inbox project `resolved` (not optimistic on click).
6. Expired or rejected actions are reconciled and explained without silently initiating another task.

**M1 implementation (`packages/runtime/src/human-actions.ts`, FEAT-020):** before reading state, a claim, release or decision authenticates the caller, re-checks delegated authority (`AuthorityExpired`) and asks the policy point for `human-input:decide` (outage → `PolicyDecisionUnavailable`). A caller in another tenant gets `NotFound`; a caller in the tenant who is not a named assignee, and holds none of the request's roles (each role is checked with the policy action `human-input:act-as-role`), gets `NotAssignee`. A duplicate decision (same decider and same input, whatever its idempotency key) is a no-op; any other decision on a resolved request is `ActionConflict`. When a task reaches a terminal state, its open requests are revoked (`ActionRevoked`) and their inbox entries are marked resolved.

All approval routes—including chat, web UI and API—must use the same command boundary. An LLM-generated approval statement does **not** replace user authorization.

## User inbox as projection

User-centric, tenant-isolated inbox entries have immutable event/request references and independently tracked markers: **delivered** (reached a client), **presented** (shown in a turn briefing or UI, with the presented revision), **read** (opened by the user), **acknowledged** (user dismissed/confirmed), **resolved** (underlying action or task reached a final state). Markers are timestamps, not a state machine; R-25 refers to this list. The runtime owns work state; the inbox owns user presentation metadata. A task may emit multiple progress updates but only actionable/significant changes should create user-visible entries.

When a conversational turn begins, the main assistant fetches a bounded current, authorized snapshot. Push/SSE may update active clients, but disconnects require durable replay and reconciliation. User-specific briefing avoids repeatedly raising unchanged items; urgency change or a new action revision permits re-presentation. An entry counts as presented once the turn that was shown it gets through: an attempt that fails, or a turn that fails or is cancelled, makes it pending again (FIX-102; up to the last 50 entries of a task that is briefed again and again, [Agent v1](contracts/agent-v1.md#conversation-turn-model) revision 18).

## Shared effective priority (proposed formula)

`effectivePriority = policyFloor(businessPriority, deadline, organizationalRules, contextualPersonalPriority)`.

The exact ranking algorithm is TBD. **M2 implementation (FEAT-027.2, `packages/runtime/src/priority.ts`):** effective severity = the entry's severity raised to its policy floor (default floors: an unresolved approval request and a failed delegated task are at least `high`); `critical` interrupts (pushed to active clients when a push hook is configured, `deliveredAt` set on success, briefing first); entries at or above the user's `briefFrom` threshold (default `normal`) or with a floor are mentioned; the rest are on-demand. The operator `rebuildInbox` re-projects committed events idempotently, keeping markers. Business priority and deadline originate from the delegated task or relevant capability; conversational context can suggest a **justified** personal adjustment. A policy-defined critical floor or expired deadline cannot be downgraded by the LLM. The importance policy determines whether to interrupt immediately, mention briefly or present only on demand. A hard user obligation cannot be muted by personal preference; user context alone never grants authority.

## Failure and acceptance tests

- Parallel chat/UI actions, duplicate approvals, conflicting accept/reject, stale request revisions, reassignment and expiry.
- Cross-user/tenant inbox reads and actions; forgery of request/task IDs; revoked permissions.
- Inbox publication failure, crash-before/after event commit, UI reconnect and idempotent projection replay.
- User offline, several concurrent conversations, revised priority, repeated turn entry and unchanged-item suppression.

## Boundary

Inbox is neither a workflow scheduler nor a second state machine for task execution. The notification policy must not make agent decisions without an authorized user action.
