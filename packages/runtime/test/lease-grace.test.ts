// FIX-093: how long the leases of other workers are left alone after an outage of the store.
import { describe, expect, it } from 'vitest';
import { LeaseGrace } from '../src/lease-grace.js';

/** One worker's grace with a lease of 1,000 ms, and looks at the leases of others: execution → when it runs out. */
function worker() {
  const grace = new LeaseGrace(1_000);
  let at = 0;
  return {
    grace,
    /** Looks `ms` later; returns the executions that are spared. */
    look: (ms: number, leases: Record<string, string>) => {
      at += ms;
      const look = grace.look(at);
      const spared = Object.entries(leases)
        .filter(([id, until]) => look.spares(id, until))
        .map(([id]) => id);
      look.done();
      return spared;
    },
  };
}

describe('LeaseGrace', () => {
  it('spares nobody as long as the store answers', () => {
    const w = worker();
    expect(w.look(0, { a: '1' })).toEqual([]);
    expect(w.look(5_000, { a: '1' })).toEqual([]);
  });

  it('after an outage every lease gets its full time once more, counted while the store answers', () => {
    const w = worker();
    w.look(0, {});
    w.grace.outage();
    expect(w.look(60_000, { a: '1', b: '2' })).toEqual(['a', 'b']);
    expect(w.look(600, { a: '1', b: '2' })).toEqual(['a', 'b']);
    expect(w.look(399, { a: '1', b: '2' })).toEqual(['a', 'b']);
    expect(w.look(1, { a: '1', b: '2' })).toEqual([]);
    expect(w.look(1, { a: '1', b: '2' })).toEqual([]);
  });

  it('a lease that was renewed, or taken, since is an ordinary one again', () => {
    const w = worker();
    w.grace.outage();
    expect(w.look(0, { a: '1' })).toEqual(['a']);
    expect(w.look(100, { a: '2', b: '1' })).toEqual([]);
  });

  it('a later outage gives a lease that was renewed in between its full time again', () => {
    const w = worker();
    w.grace.outage();
    w.look(0, { a: '1' });
    w.look(990, { a: '2' });
    w.grace.outage();
    expect(w.look(5_000, { a: '2' })).toEqual(['a']);
    expect(w.look(999, { a: '2' })).toEqual(['a']);
    expect(w.look(1, { a: '2' })).toEqual([]);
  });

  it('a store that fails after every look delays recovery, for ten looks at most, but does not prevent it', () => {
    const w = worker();
    w.grace.outage();
    let looks = 0;
    while (w.look(30_000, { a: '1' }).length) {
      looks++;
      w.grace.outage();
    }
    expect(looks).toBe(10);
  });

  it('a look that failed leaves no trace', () => {
    const w = worker();
    w.look(0, {});
    w.grace.outage();
    const failed = w.grace.look(5_000);
    expect(failed.spares('a', '1')).toBe(true); // and then the transaction fails: no done()
    expect(w.look(6_000, { a: '1' })).toEqual(['a']);
    expect(w.look(999, { a: '1' })).toEqual(['a']);
  });

  it('an outage during a look counts for the next one', () => {
    const w = worker();
    w.look(0, {});
    const look = w.grace.look(100);
    w.grace.outage();
    expect(look.spares('a', '1')).toBe(false);
    look.done();
    expect(w.look(200, { a: '1' })).toEqual(['a']);
  });

  it('of looks that overlap, the time between them counts once', () => {
    const w = worker();
    w.look(0, {});
    w.grace.outage();
    w.look(0, { a: '1' });
    const [first, second] = [w.grace.look(400), w.grace.look(500)];
    for (const look of [first, second]) {
      expect(look.spares('a', '1')).toBe(true);
      look.done();
    }
    expect(w.look(999, { a: '1' })).toEqual(['a']);
    expect(w.look(1, { a: '1' })).toEqual([]);
  });

  it('a clock that is set back does not lengthen the wait', () => {
    const w = worker();
    w.look(3_600_000, {});
    w.grace.outage();
    expect(w.look(-3_600_000, { a: '1' })).toEqual(['a']);
    expect(w.look(-10, { a: '1' })).toEqual(['a']);
    expect(w.look(1_000, { a: '1' })).toEqual([]);
  });
});
