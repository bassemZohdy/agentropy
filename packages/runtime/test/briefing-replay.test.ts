// FIX-102: a briefing counts when the attempt that was given it gets through. Until then its entries are nobody else's,
// and after a retry, a failed turn or a cancelled one they are shown again.
import {
  AgentropyError,
  type Agent,
  type AgentContext,
  type AgentDisposition,
  type AgentInvocation,
  type InboxEntry,
} from '@agentropy/core';
import { describe, expect, it } from 'vitest';
import { MAX_RETURNS, MAX_SHOWN } from '../src/inbox-entry.js';
import type { StoredExecution, TaskRecord } from '../src/index.js';
import { alice, code, harness, sqliteTempStore } from './harness.js';

type Turn = { text: string; sessionId: string };
type Handle = (
  inv: AgentInvocation<Turn>,
  ctx: AgentContext,
  brief: (limit?: number) => Promise<string[]>,
) => Promise<AgentDisposition<unknown>>;

const reply = (titles: string[]): AgentDisposition<unknown> => ({
  kind: 'completed',
  output: { reply: titles.join('; ') || 'Nothing new.' },
});
const breaks = (retryable = true): AgentDisposition<unknown> => ({
  kind: 'failed',
  code: 'ProviderUnavailable',
  message: 'the model is away',
  retryable,
});

/** Alice's chat agent, and a monitor that puts entries into her inbox. */
async function chat(handle: Handle) {
  const h = harness({ store: sqliteTempStore(), builtin: true });
  const assistant: Agent<Turn> = {
    handle: (inv, ctx) =>
      handle(inv, ctx, async (limit) => {
        const { entries } = await ctx.capabilities.invoke<
          unknown,
          { entries: InboxEntry[] }
        >('conversation', 'briefing', {
          sessionId: inv.input.sessionId,
          ...(limit ? { limit } : {}),
        });
        return entries.map((e) => e.title);
      }),
  };
  h.define('chat', assistant as Agent, {
    profile: { id: 'conversational', version: '1.0.0' },
  });
  h.define(
    'monitor',
    {
      handle: async (inv, ctx) => {
        const { titles, dedupeKey } = inv.input as {
          titles: string[];
          dedupeKey?: string;
        };
        for (const title of titles)
          await ctx.capabilities.invoke(
            'notification',
            'notify',
            {
              severity: 'high',
              title,
              body: title,
              ...(dedupeKey ? { dedupeKey } : {}),
            },
            { stepKey: title },
          );
        return { kind: 'completed', output: {} };
      },
    },
    { capabilities: [{ id: 'notification', versionRange: '^1.0.0' }] },
  );
  const me = await h.instance('chat');
  const monitor = await h.instance('monitor');
  let n = 0;
  const run = async (rounds = 1) => {
    for (let i = 0; i < rounds; i++) {
      await h.runtime.runUntilIdle();
      h.clock.advanceBy(10_000);
    }
  };
  const notify = async (titles: string[], dedupeKey?: string) => {
    await h.delegate(monitor.id, { titles, dedupeKey }, `n${++n}`);
    await run();
  };
  const say = (text: string) =>
    h.tasks.submitTurn(
      { instanceId: me.id, sessionId: 's', text, idempotencyKey: `t${++n}` },
      alice,
    );
  /** One turn to its end: the reply, or how it ended. */
  const ask = async (text = 'news?') => {
    const { taskId } = await say(text);
    await run(4);
    const { status } = await h.tasks.getTask(taskId, alice);
    return status === 'completed'
      ? (await h.tasks.getResult<{ reply: string }>(taskId, alice)).reply
      : status;
  };
  const pending = async () =>
    (await h.inbox.list({}, alice)).entries
      .filter((e) => e.markers.presentedRevision !== e.revision)
      .map((e) => e.title);
  return { h, ask, notify, pending, run, say };
}

describe('a briefing counts when the attempt gets through', () => {
  it('a retried attempt gets the entries of the one that failed, and those that came since', async () => {
    const seen: string[][] = [];
    const c = await chat(async (inv, _ctx, brief) => {
      seen.push(await brief());
      if (inv.attempt === 1) {
        await c.h.inbox.briefing(alice); // nothing is left for anybody else meanwhile
        return breaks();
      }
      return reply(seen.at(-1)!);
    });
    await c.notify(['ACME is at 99']);
    const { taskId } = await c.say('news?');
    await c.h.runtime.runUntilIdle();
    await c.notify(['ACME is at 98']); // also runs the second attempt, before this entry exists or after
    await c.run(3);
    expect(seen[0]).toEqual(['ACME is at 99']);
    expect(seen[1]).toContain('ACME is at 99');
    expect(await c.h.tasks.getResult(taskId, alice)).toEqual({
      reply: seen[1]!.join('; '),
    });
    // The turn has replied: the next one does not repeat it.
    expect(await c.ask()).not.toContain('99');
  });

  it('a turn that fails for good, or is cancelled, leaves them to the next turn', async () => {
    let mode: 'fail' | 'hang' | 'ok' = 'fail';
    const c = await chat(async (_inv, ctx, brief) => {
      const titles = await brief();
      if (mode === 'fail') return breaks(false);
      if (mode === 'hang')
        await new Promise((resolve) =>
          ctx.signal.addEventListener('abort', resolve),
        );
      return reply(titles);
    });
    await c.notify(['ACME is at 99']);
    expect(await c.ask()).toBe('failed');
    expect(await c.pending()).toEqual(['ACME is at 99']);

    mode = 'hang';
    const { taskId } = await c.say('news?');
    const running = c.h.runtime.runUntilIdle();
    await expect.poll(() => c.pending()).toEqual([]);
    await c.h.tasks.cancel(taskId, alice);
    await running;
    expect((await c.h.tasks.getTask(taskId, alice)).status).toBe('cancelled');
    expect(await c.pending()).toEqual(['ACME is at 99']);

    mode = 'ok';
    expect(await c.ask()).toBe('ACME is at 99');
    expect(await c.ask()).toBe('Nothing new.');
  });

  it('a worker that dies in the turn takes nothing with it', async () => {
    let dead = true;
    const c = await chat(async (_inv, _ctx, brief) => {
      const titles = await brief();
      if (dead) await new Promise(() => undefined); // killed here
      return reply(titles);
    });
    await c.notify(['ACME is at 99']);
    const { taskId } = await c.say('news?');
    void c.h.runtime.runUntilIdle();
    await expect.poll(() => c.pending()).toEqual([]);
    dead = false;
    // Another worker finds the lease expired.
    await c.h.store.transaction(async (tx) => {
      for (const e of await tx.find<StoredExecution>('executions', {
        where: { state: 'running' },
      }))
        await tx.update('executions', e.id, e.revision, {
          ...e.value,
          leaseExpiresAt: '2026-01-01T00:00:00.000Z',
        });
    });
    const other = harness({ store: c.h.store, builtin: true });
    for (const d of ['chat', 'monitor'])
      other.define(d, c.h.handlers.get({ id: d, version: '1.0.0' })!, {
        ...c.h.definitions.require({ id: d, version: '1.0.0' }),
      });
    other.clock.advanceBy(60_000);
    await other.runtime.recoverExpiredLeases();
    await other.runtime.runUntilIdle();
    expect(await other.tasks.getResult(taskId, alice)).toEqual({
      reply: 'ACME is at 99',
    });
  });

  it('two turns at a time do not show the same entry, and a second briefing of one attempt shows what is new', async () => {
    const c = await chat(async (_inv, _ctx, brief) => {
      const first = await brief(1);
      return reply([...first, '|', ...(await brief())]);
    });
    await c.notify(['one', 'two', 'three']);
    const turns = [await c.say('a'), await c.say('b')];
    await c.run(2);
    const replies = await Promise.all(
      turns.map((t) => c.h.tasks.getResult<{ reply: string }>(t.taskId, alice)),
    );
    const shown = replies
      .flatMap((r) => r.reply.split('; '))
      .filter((t) => t !== '|');
    expect(shown.sort()).toEqual(['one', 'three', 'two']);
  });

  it('gives back only what is still as the briefing left it', async () => {
    let act: (id: string) => Promise<unknown> = async () => undefined;
    const c = await chat(async (inv, _ctx, brief) => {
      const titles = await brief();
      if (inv.input.text !== 'break') return reply(titles);
      await act((await c.h.inbox.list({}, alice)).entries[0]!.entryId);
      return breaks(false);
    });
    await c.notify(['ACME is at 99'], 'acme');
    // The user reads the inbox itself and acknowledges the entry: it stays so.
    act = (id) => c.h.inbox.mark(id, 'acknowledged', alice);
    expect(await c.ask('break')).toBe('failed');
    expect(await c.ask()).toBe('Nothing new.');

    // The entry is revised meanwhile: the new text is shown, once.
    await c.notify(['BETA is at 5'], 'beta');
    act = async () => {
      act = async () => undefined;
      await c.h.delegate(
        (await c.h.instance('monitor')).id,
        { titles: ['BETA is at 4'], dedupeKey: 'beta' },
        'revise',
      );
    };
    expect(await c.ask('break')).toBe('failed');
    expect(await c.ask()).toBe('BETA is at 4');
    expect(await c.ask()).toBe('Nothing new.');
  });

  it('an entry the handler cannot digest does not fail every turn from then on', async () => {
    let briefings = 0;
    const c = await chat(async (_inv, _ctx, brief) => {
      const titles = await brief();
      if (titles.includes('poison')) {
        briefings++;
        throw new TypeError('cannot read properties of undefined');
      }
      return reply(titles);
    });
    await c.notify(['poison', 'ACME is at 99']);
    const outcomes: string[] = [];
    for (let i = 0; i < 5; i++) outcomes.push(await c.ask());
    expect(outcomes.filter((o) => o !== 'failed')).toEqual([
      'Nothing new.',
      'Nothing new.',
    ]);
    expect(briefings).toBe(MAX_RETURNS + 1);
    // It is not lost: it stays in the inbox, marked as presented. A new text gets a new chance.
    expect((await c.h.inbox.list({}, alice)).entries).toHaveLength(2);
    expect(await c.pending()).toEqual([]);
  });

  it('a task that is briefed each time it is woken keeps notes of the latest entries only', async () => {
    const digests: string[][] = [];
    const c = await chat(async (_inv, _ctx, brief) => {
      digests.push(await brief(MAX_SHOWN));
      const tomorrow = Date.parse(c.h.clock.iso()) + 86_400_000;
      return {
        kind: 'waiting',
        checkpoint: null,
        wakeup: {
          anyOf: [{ kind: 'timer', at: new Date(tomorrow).toISOString() }],
        },
      };
    });
    const { taskId } = await c.say('a digest every day, please');
    await c.h.runtime.runUntilIdle();
    const titles: string[] = [];
    const noted: number[] = [];
    for (let day = 0; day < 9; day++) {
      const today = Array.from({ length: 7 }, (_, i) => `${day}.${i}`);
      titles.push(...today);
      await c.notify(today);
      c.h.clock.advanceBy(86_400_000);
      await c.h.wakeups.poll();
      await c.h.runtime.runUntilIdle();
      const task = await c.h.store.transaction((tx) =>
        tx.get<TaskRecord>('tasks', taskId),
      );
      noted.push(
        (task!.value.briefings ?? []).reduce((n, b) => n + b.entries.length, 0),
      );
    }
    expect(digests.flat()).toEqual(titles); // each of them once
    expect(noted).toEqual([7, 14, 21, 28, 35, 42, 49, 49, 49]);
    await c.h.tasks.cancel(taskId, alice);
    expect(
      (await c.h.inbox.list({ limit: 200 }, alice)).entries
        .filter((e) => e.markers.presentedRevision !== e.revision)
        .map((e) => e.title),
    ).toEqual(titles.slice(-49));
  });

  it('a handler that has lost its execution gets no briefing', async () => {
    let late!: Promise<string>;
    let go = () => {};
    const c = await chat(async (inv, _ctx, brief) => {
      if (inv.attempt === 1) {
        late = new Promise<void>((resolve) => (go = resolve)).then(() =>
          code(brief()),
        );
        return breaks();
      }
      return reply(await brief());
    });
    await c.notify(['ACME is at 99']);
    const { taskId } = await c.say('news?');
    await c.h.runtime.runUntilIdle();
    go();
    expect(await late).toBe('StaleRevision');
    await c.run(2);
    expect(await c.h.tasks.getResult(taskId, alice)).toEqual({
      reply: 'ACME is at 99',
    });
  });

  it('an error with its cause is not hidden by the give-back', async () => {
    const c = await chat(async (_inv, _ctx, brief) => {
      await brief();
      throw new AgentropyError('PermissionDenied', 'no');
    });
    await c.notify(['ACME is at 99']);
    const { taskId } = await c.say('news?');
    await c.run(2);
    expect((await c.h.tasks.getTask(taskId, alice)).outcome).toEqual({
      code: 'PermissionDenied',
      message: 'no',
    });
  });
});
