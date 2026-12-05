import { describe, expect, it, vi } from 'vitest';
import { MemoryFeedStore } from '../../test/memory-feed-store';
import type { PostOutcome } from '../slack/slack-webhook';
import {
  FEED_BATCH,
  FEED_MAX_AGE_MS,
  FEED_OVERLAP_MS,
  HALT_DELAY_MS,
  POST_INTERVAL_MS,
  runFeedTick,
  settleInterrupted,
  type FeedAlerts,
  type FeedDeps,
} from './feed-run';
import type { RawFact } from './feed-store';

const NOW = new Date('2026-10-19T10:00:00Z');
const USER = '0123456789abcdef01234567';

function signup(id: string, recordedAt: Date, extra: Record<string, unknown> = {}): RawFact {
  return {
    _id: id,
    type: 'account.signed_up',
    occurredAt: recordedAt,
    recordedAt,
    payload: { userId: USER, language: 'FR' },
    relay: 'queue',
    ...extra,
  };
}

const at = (secondsBeforeNow: number) => new Date(NOW.getTime() - secondsBeforeNow * 1000);

function setup(facts: RawFact[], outcomes: PostOutcome[] = []) {
  const store = new MemoryFeedStore(facts);
  store.checkpoint = at(600);
  store.users.set(USER, { email: 'a@b.fr' });
  const posted: string[] = [];
  const alerts = { raise: vi.fn<FeedAlerts['raise']>(async () => {}), clear: vi.fn<FeedAlerts['clear']>() };
  const sleep = vi.fn<FeedDeps['sleep']>(async () => {});
  const deps: FeedDeps = {
    store,
    post: async (message) => {
      posted.push(typeof message === 'string' ? message : message.text);
      return outcomes.shift() ?? { kind: 'sent' };
    },
    alerts,
    prefix: '',
    envTag: 'PROD',
    storeEvents: false,
    now: () => NOW,
    sleep,
  };
  return { store, posted, alerts, sleep, deps };
}

const tick = (deps: FeedDeps, signal = new AbortController().signal) => runFeedTick(deps, signal);

describe('runFeedTick', () => {
  it('poste chaque fait nouveau une fois, au rythme de Slack, et avance le point de reprise', async () => {
    const { store, posted, sleep, deps } = setup([signup('b', at(30)), signup('a', at(60))]);
    expect(await tick(deps)).toEqual({ kind: 'done' });
    expect(posted).toEqual(['🎵 Nouvel inscrit *FR* sur *GalaxyConvert* 🎵\na@b.fr', expect.any(String)]);
    expect([...store.posts.keys()]).toEqual(['a', 'b']);
    expect(store.posts.get('a')?.status).toBe('sent');
    expect(sleep).toHaveBeenCalledWith(POST_INTERVAL_MS);
    expect(store.checkpoint).toEqual(at(30));

    expect(await tick(deps)).toEqual({ kind: 'done' });
    expect(posted).toHaveLength(2);
  });

  it('relit en arrière du point de reprise et rattrape un fait devenu visible en retard', async () => {
    const { store, posted, deps } = setup([signup('late', at(660))]);
    await tick(deps);
    expect(store.reads[0].recordedAt).toEqual(new Date(at(600).getTime() - FEED_OVERLAP_MS));
    expect(posted).toHaveLength(1);
    expect(store.checkpoint).toEqual(at(600));
  });

  it('au premier démarrage, part de maintenant sans rejouer l’historique', async () => {
    const { store, posted, deps } = setup([signup('old', at(3600))]);
    store.checkpoint = null;
    await tick(deps);
    expect(posted).toHaveLength(0);
    expect(store.checkpoint).toEqual(NOW);
  });

  it('préfixe le message hors prod', async () => {
    const { posted, deps } = setup([signup('a', at(30))]);
    await tick({ ...deps, prefix: '[PREPROD] ' });
    expect(posted[0]).toMatch(/^\[PREPROD\] 🎵 Nouvel inscrit/);
  });

  it.each([
    ['superseded', { type: 'subscription.ended', payload: { userId: USER, language: 'FR', offerType: 'solo', reason: 'superseded' } }],
    ['stale', { occurredAt: new Date(NOW.getTime() - FEED_MAX_AGE_MS - 1) }],
  ])('n’annonce pas un fait %s', async (reason, extra) => {
    const { store, posted, deps } = setup([signup('a', at(30), extra)]);
    await tick(deps);
    expect(posted).toHaveLength(0);
    expect(store.posts.get('a')).toMatchObject({ status: 'skipped', reason });
  });

  it.each([
    ['user_not_found', undefined],
    ['marketing_excluded', { email: 'a@b.fr', marketingExcluded: true }],
    ['internal_account', { email: 'a@b.fr', isInternal: true }],
  ])('garde du sujet : %s', async (reason, user) => {
    const { store, posted, deps } = setup([signup('a', at(30))]);
    if (user) store.users.set(USER, user);
    else store.users.clear();
    await tick(deps);
    expect(posted).toHaveLength(0);
    expect(store.posts.get('a')).toMatchObject({ status: 'skipped', reason });
  });

  it('un fait hors contrat est écarté avec une alerte, le fil continue', async () => {
    const { store, posted, alerts, deps } = setup([signup('bad', at(60), { payload: { userId: 'x' } }), signup('ok', at(30))]);
    await tick(deps);
    expect(store.posts.get('bad')).toMatchObject({ status: 'skipped', reason: 'invalid' });
    expect(alerts.raise).toHaveBeenCalledWith('feed:invalid', expect.any(String), ['bad (account.signed_up)']);
    expect(posted).toHaveLength(1);
  });

  it('un message refusé par Slack n’est pas renvoyé, le fil continue', async () => {
    const { store, posted, alerts, deps } = setup([signup('a', at(60)), signup('b', at(30))], [
      { kind: 'rejected', detail: 'HTTP 400 invalid_payload' },
    ]);
    expect(await tick(deps)).toEqual({ kind: 'done' });
    expect(store.posts.get('a')).toMatchObject({ status: 'failed', reason: 'HTTP 400 invalid_payload' });
    expect(alerts.raise).toHaveBeenCalledWith('feed:rejected', expect.any(String), ['a', 'HTTP 400 invalid_payload']);
    expect(posted).toHaveLength(2);
    await tick(deps);
    expect(posted).toHaveLength(2);
  });

  it('Slack injoignable : rend le fait, s’arrête, attend au moins Retry-After, puis reprend', async () => {
    const { store, posted, alerts, deps } = setup([signup('a', at(60)), signup('b', at(30))], [
      { kind: 'not_sent', detail: 'HTTP 429', retryAfterMs: 120_000 },
    ]);
    expect(await tick(deps)).toEqual({ kind: 'halted', retryInMs: 120_000 });
    expect(store.posts.has('a')).toBe(false);
    expect(alerts.raise).toHaveBeenCalledWith('feed:not_sent', expect.any(String), ['HTTP 429']);

    expect(await tick(deps)).toEqual({ kind: 'done' });
    expect(posted).toHaveLength(3);
    expect(store.posts.get('a')?.status).toBe('sent');
    expect(alerts.clear).toHaveBeenCalledWith('feed:not_sent');
  });

  it('webhook révoqué sans Retry-After : pause par défaut', async () => {
    const { deps } = setup([signup('a', at(30))], [{ kind: 'not_sent', detail: 'HTTP 403 action_prohibited' }]);
    expect(await tick(deps)).toEqual({ kind: 'halted', retryInMs: HALT_DELAY_MS });
  });

  it('issue inconnue : le fait reste incertain, n’est jamais renvoyé, le fil s’arrête', async () => {
    const { store, posted, alerts, deps } = setup([signup('a', at(60)), signup('b', at(30))], [
      { kind: 'unknown', detail: 'TimeoutError' },
    ]);
    expect(await tick(deps)).toEqual({ kind: 'halted', retryInMs: HALT_DELAY_MS });
    expect(store.posts.get('a')).toMatchObject({ status: 'uncertain', reason: 'TimeoutError' });
    expect(alerts.raise).toHaveBeenCalledWith('feed:uncertain:a', expect.any(String), ['a', 'TimeoutError']);
    expect(store.checkpoint).toEqual(at(600));

    await tick(deps);
    expect(posted).toHaveLength(2);
    expect(store.posts.get('b')?.status).toBe('sent');
  });

  it('un fait réservé par un autre lecteur n’est pas posté', async () => {
    const { store, posted, deps } = setup([signup('a', at(30))]);
    const settledIds = store.settledIds.bind(store);
    store.settledIds = async (ids) => {
      const settled = await settledIds(ids);
      await store.claim({ id: 'a', type: 'account.signed_up', recordedAt: at(30) }, 'processing');
      return settled;
    };
    await tick(deps);
    expect(posted).toHaveLength(0);
  });

  it('parcourt le journal par pages au-delà d’un lot plein', async () => {
    const facts = Array.from({ length: FEED_BATCH + 1 }, (_, i) =>
      signup(`f${String(i).padStart(4, '0')}`, at(300), { occurredAt: at(300) }),
    );
    const { store, posted, deps } = setup(facts);
    for (const fact of facts.slice(0, FEED_BATCH)) await store.claim({ id: fact._id, type: 'x', recordedAt: at(300) }, 'skipped');
    await tick(deps);
    expect(store.reads).toHaveLength(2);
    expect(store.reads[1]).toEqual({ recordedAt: at(300), id: `f${String(FEED_BATCH - 1).padStart(4, '0')}` });
    expect(posted).toHaveLength(1);
  });

  it('s’arrête entre deux faits quand le service s’arrête', async () => {
    const controller = new AbortController();
    const { posted, deps } = setup([signup('a', at(60)), signup('b', at(30))]);
    const post = deps.post;
    deps.post = async (text) => {
      controller.abort();
      return post(text);
    };
    expect(await tick(deps, controller.signal)).toEqual({ kind: 'done' });
    expect(posted).toHaveLength(1);
  });
});

describe('settleInterrupted', () => {
  it('passe les réservations orphelines en incertain et alerte une fois', async () => {
    const { store, alerts } = setup([]);
    await store.claim({ id: 'a', type: 'account.signed_up', recordedAt: at(30) }, 'processing');
    await settleInterrupted(store, alerts);
    expect(store.posts.get('a')).toMatchObject({ status: 'uncertain', reason: 'interrupted' });
    expect(alerts.raise).toHaveBeenCalledWith('feed:interrupted', expect.stringContaining('1 message'), ['a']);

    alerts.raise.mockClear();
    await settleInterrupted(store, alerts);
    expect(alerts.raise).not.toHaveBeenCalled();
  });
});
