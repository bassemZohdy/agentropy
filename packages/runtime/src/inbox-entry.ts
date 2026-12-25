/**
 * Stored inbox entries, and what becomes of those a turn was shown.
 *
 * A briefing counts when the attempt that was given it gets through (FIX-102). Its entries are marked presented as they
 * are handed out, so that no other turn shows them as well, and are pending again when the attempt fails or the turn
 * ends without a reply.
 */
import type { InboxEntry, StoreTx } from '@agentropy/core';
import type { TaskRecord } from './task-service.js';

export interface StoredInboxEntry extends InboxEntry {
  ownerId: string;
  status: 'open' | 'resolved';
  /** Recent source event IDs already applied (projection idempotency). */
  applied: string[];
  /**
   * 1 while the entry is neither acknowledged nor presented at its current revision, i.e. the briefing may show it.
   * Indexed; kept in step by `settle` on every write. Entries written before the field existed lack it.
   */
  pending?: 0 | 1;
  /** How often turns that failed have given the entry back at this revision. */
  returned?: { revision: number; times: number };
}

/** The entry with `pending` recomputed from its markers and revision. */
export const settle = (e: StoredInboxEntry): StoredInboxEntry => ({
  ...e,
  pending:
    !e.markers.acknowledgedAt && e.markers.presentedRevision !== e.revision
      ? 1
      : 0,
});

/** What one briefing showed a turn; the task keeps it until it ends. */
export interface ShownBriefing {
  activation: number;
  /** The call it answered: when that has to be repeated, it shows the same again. */
  callId?: string;
  at: string;
  entries: {
    entryId: string;
    revision: number;
    /** The markers that the briefing replaced. */
    before: Pick<InboxEntry['markers'], 'presentedAt' | 'presentedRevision'>;
  }[];
}

/** The most entries that one briefing shows, and that a task keeps notes of from activations that are over. */
export const MAX_SHOWN = 50;

/** After this many returns an entry stays marked, so that one a handler cannot digest does not fail every turn. */
export const MAX_RETURNS = 10;

/** Makes entries pending again as they were before these briefings, unless something has happened to them since. */
export async function giveBack(
  tx: StoreTx,
  briefings: readonly ShownBriefing[],
  counted = true,
): Promise<void> {
  // Newest first: an entry that was revised in between has been shown twice.
  for (const { at, entries } of [...briefings].reverse())
    for (const { entryId, revision, before } of entries) {
      const doc = await tx.get<StoredInboxEntry>('inbox', entryId);
      if (!doc) continue;
      const { presentedAt, presentedRevision, ...markers } = doc.value.markers;
      if (
        markers.acknowledgedAt ||
        presentedAt !== at ||
        presentedRevision !== revision ||
        doc.value.revision !== revision
      )
        continue;
      const last = doc.value.returned;
      const times =
        (last?.revision === revision ? last.times : 0) + (counted ? 1 : 0);
      if (times > MAX_RETURNS) continue;
      await tx.update<StoredInboxEntry>(
        'inbox',
        doc.id,
        doc.revision,
        settle({
          ...doc.value,
          markers: { ...markers, ...before },
          returned: { revision, times },
        }),
      );
    }
}

/**
 * The briefings a task keeps when it goes from `cur` to `to`. A failed attempt gives back its own, a turn that fails or
 * is cancelled all of them; for one that completes they have done what they were for. A task can live for years and be
 * shown entries each time it is woken, so it keeps the latest, and the older ones count as presented.
 */
export async function briefingsAfter(
  tx: StoreTx,
  cur: TaskRecord,
  to: TaskRecord['status'],
): Promise<ShownBriefing[] | undefined> {
  const all = cur.briefings;
  if (!all || to === 'completed') return undefined;
  const ends = to === 'failed' || to === 'cancelled';
  const retried = cur.status === 'running' && to === 'assigned';
  const lost = all.filter(
    (b) => ends || (retried && b.activation === cur.activation),
  );
  await giveBack(tx, lost);
  let entries = 0;
  const kept = all
    .filter((b) => b.entries.length && !lost.includes(b))
    .reverse()
    .filter((b) => (entries += b.entries.length) <= MAX_SHOWN)
    .reverse();
  return kept.length ? kept : undefined;
}
