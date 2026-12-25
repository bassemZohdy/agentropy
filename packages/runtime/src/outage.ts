/**
 * What the runtime does while its store cannot answer (ADR-0028). The work that a worker holds waits for the store
 * (FIX-093), and so does what a handler asks for through its context (FIX-103).
 */
import { AgentropyError, isAgentropyError } from '@agentropy/core';

export const hasReason = (err: AgentropyError, reason: string): boolean =>
  err.details?.['reason'] === reason;

/**
 * What a store reports while it cannot answer: out of reach, or a statement or lock that took too long; also as the
 * reason why an audit record could not be written. A closed store is not coming back.
 */
export const isOutage = (err: unknown): boolean =>
  isAgentropyError(err, 'AuditCommitUnavailable')
    ? isOutage(err.cause)
    : (isAgentropyError(err, 'ProviderUnavailable') ||
        isAgentropyError(err, 'Timeout')) &&
      !hasReason(err, 'closed');

/** A store that has given up on a conflict: the next try can get through. */
export const isConflict = (err: unknown): boolean =>
  isAgentropyError(err, 'StaleRevision') && hasReason(err, 'serialization');

/**
 * One of the two of which the store says that it is its own (`kind: "store"`). An error without that can be another
 * provider's, which may be away for good, or have done what it was called for before it failed.
 */
export function isStoreOutage(err: unknown): boolean {
  const failure = isAgentropyError(err, 'AuditCommitUnavailable')
    ? err.cause
    : err;
  return (
    isAgentropyError(failure) &&
    failure.details?.['kind'] === 'store' &&
    (isOutage(failure) || isConflict(failure))
  );
}

/**
 * For how long, in all, the store has not answered a worker. An outage begins when a request is made that fails, and ends
 * with the next answer, to whichever request.
 */
export class Downtime {
  private total = 0;
  private since: number | undefined;
  /** When the store last answered: requests overlap, and time before that is not counted again. */
  private last = -Infinity;
  /** Heartbeats that have no answer yet. */
  private beating = 0;

  /**
   * Makes a request. The time that a heartbeat takes counts at once, not only when it has failed: requests to a server
   * that has gone without a word hang. Others are too frequent for that, as their usual time would add up.
   */
  async of<T>(request: () => Promise<T>, heartbeat: boolean): Promise<T> {
    const asked = performance.now();
    if (heartbeat) {
      this.beating++;
      this.since ??= asked;
    }
    let away = false;
    try {
      return await request();
    } catch (err) {
      away = isOutage(err);
      throw err;
    } finally {
      if (heartbeat) this.beating--;
      if (away) this.since ??= Math.max(asked, this.last);
      else this.answered();
    }
  }

  answered(): void {
    this.total = this.ms;
    this.last = performance.now();
    // A heartbeat that is still waiting goes on counting: the store may have gone right after this answer.
    this.since = this.beating ? this.last : undefined;
  }

  get ms(): number {
    return (
      this.total +
      (this.since === undefined ? 0 : performance.now() - this.since)
    );
  }
}

/** The longest pause between two tries. */
export const LONGEST_PAUSE_MS = 1_000;

/** The pause before another try: 50 ms at first, doubling up to `longest`. An abort cuts it short. */
export const pause = (
  tries: number,
  longest = LONGEST_PAUSE_MS,
  signal?: AbortSignal,
): Promise<void> =>
  new Promise((resolve) => {
    const end = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', end);
      resolve();
    };
    const timer = setTimeout(end, Math.min(50 * 2 ** tries, longest));
    if (signal?.aborted) end();
    else signal?.addEventListener('abort', end, { once: true });
  });

/**
 * Makes an access to the store, and makes it again for as long as the store cannot answer (FIX-103). The outage may have
 * swallowed only the answer, so the access must be one that can be repeated; it is told when it is. With a `signal` the
 * wait ends when that is aborted, with its reason.
 */
export async function outlastOutage<T>(
  access: (again: boolean) => Promise<T>,
  options: {
    signal?: AbortSignal;
    /** Gets the first failure. */
    noted?: (err: unknown) => void;
  } = {},
): Promise<T> {
  for (let tries = 0; ; tries++) {
    try {
      return await access(tries > 0);
    } catch (err) {
      if (!isStoreOutage(err)) throw err;
      if (tries === 0) options.noted?.(err);
    }
    await pause(tries, undefined, options.signal);
    options.signal?.throwIfAborted();
  }
}

/**
 * Makes a call that leaves the store. If the callee fails because of an outage of a store that it uses, ours even, the
 * error is the callee's: the call may have had its effect, and is not made again here.
 */
export async function outside<T>(
  kind: string,
  call: () => Promise<T>,
): Promise<T> {
  try {
    return await call();
  } catch (err) {
    if (!isStoreOutage(err)) throw err;
    const { code, message, details } = err as AgentropyError;
    throw new AgentropyError(code, message, {
      details: { ...details, kind },
      cause: err,
    });
  }
}
