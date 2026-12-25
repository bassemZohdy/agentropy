/**
 * Which leases of other workers are left alone although they have run out (FIX-093). A lease that ran out while the
 * store could not answer proves nothing: its owner could not renew it either. So the leases other workers hold when an
 * outage is over are spared, each until it has gone without a renewal for one `leaseMs` in which the store answered. A
 * lease that is renewed, or taken, after the outage is an ordinary one again.
 */
export class LeaseGrace {
  /** How often the store has failed this worker, now and at the last look. */
  private outages = 0;
  private outagesSeen = 0;
  private lookedAt = 0;
  /** By execution: when its lease ran out or will, and for how much longer it is spared. */
  private spared: ReadonlyMap<string, { until: string; ms: number }> =
    new Map();

  constructor(private readonly leaseMs: number) {}

  /** The store has failed this worker. */
  outage(): void {
    this.outages++;
  }

  /**
   * Begins a look at the leases, at the time `at` (ms). It counts once `done()` is called: one that fails leaves no
   * trace, and of looks that overlap the last one counts.
   */
  look(at: number): {
    /** Whether this lease of another worker is left alone. To be asked for each of them, also before it runs out. */
    spares: (executionId: string, until: string) => boolean;
    done: () => void;
  } {
    const { outages, spared: before } = this;
    const cutOff = outages !== this.outagesSeen;
    // Never negative: a clock that was set back must not lengthen the wait. Of a time with an outage in it, a tenth of a
    // lease counts at most, but that much does: a store that fails again and again must not put recovery off for ever.
    const answered = Math.min(
      Math.max(0, at - this.lookedAt),
      cutOff ? this.leaseMs / 10 : Infinity,
    );
    const spared = new Map<string, { until: string; ms: number }>();
    return {
      spares: (executionId, until) => {
        const last = before.get(executionId);
        let ms = cutOff ? this.leaseMs : 0;
        if (last?.until === until) ms = last.ms - answered; // not renewed since the last look
        if (ms > 0) spared.set(executionId, { until, ms });
        return ms > 0;
      },
      done: () => {
        this.outagesSeen = outages;
        this.lookedAt = at;
        this.spared = spared;
      },
    };
  }
}
