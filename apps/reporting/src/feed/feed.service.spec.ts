import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryFeedStore } from '../../test/memory-feed-store';
import { HALT_DELAY_MS, type FeedAlerts, type FeedDeps } from './feed-run';
import { HEARTBEAT_MAX_AGE_MS } from '../heartbeat';
import { FeedService, KEEPALIVE_MS, POLL_MS } from './feed.service';

const NOW = new Date('2026-10-19T10:00:00Z');

function setup() {
  const store = new MemoryFeedStore();
  store.checkpoint = NOW;
  const alerts = { raise: vi.fn<FeedAlerts['raise']>(async () => {}), clear: vi.fn<FeedAlerts['clear']>() };
  const deps: FeedDeps = {
    store,
    post: vi.fn<FeedDeps['post']>(async () => ({ kind: 'sent' })),
    alerts,
    prefix: '',
    envTag: 'PROD',
    storeEvents: false,
    now: () => NOW,
    sleep: async () => {},
  };
  const log = { error: vi.fn<(message: string) => void>() };
  const readFacts = vi.spyOn(store, 'readFacts');
  const beat = vi.fn<() => Promise<void>>(async () => {});
  return { store, alerts, deps, log, readFacts, beat, service: new FeedService(deps, log, beat) };
}

describe('FeedService', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('règle les réservations orphelines au démarrage, puis lit le journal en boucle', async () => {
    const { store, readFacts, service } = setup();
    await store.claim({ id: 'x', type: 't', recordedAt: NOW }, 'processing');
    await service.onApplicationBootstrap();
    expect(store.posts.get('x')?.status).toBe('uncertain');

    await vi.advanceTimersByTimeAsync(0);
    expect(readFacts).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(readFacts).toHaveBeenCalledTimes(2);
    await service.onModuleDestroy();
  });

  it('bat dès le démarrage, avant le premier passage', async () => {
    const { beat, readFacts, service } = setup();
    await service.onApplicationBootstrap();
    expect(beat).toHaveBeenCalledTimes(1);
    expect(readFacts).not.toHaveBeenCalled();
    await service.onModuleDestroy();
  });

  it('bat à la fin de chaque passage, réussi ou en échec', async () => {
    const { beat, readFacts, service } = setup();
    readFacts.mockRejectedValueOnce(new Error('Mongo injoignable'));
    await service.onApplicationBootstrap();
    await vi.advanceTimersByTimeAsync(0);
    expect(beat).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(HALT_DELAY_MS);
    expect(readFacts).toHaveBeenCalledTimes(2);
    expect(beat.mock.calls.length).toBeGreaterThanOrEqual(3);
    await service.onModuleDestroy();
  });

  it('bat pendant un Retry-After de Slack plus long que le seuil du HEALTHCHECK', async () => {
    const { store, deps, beat, readFacts, service } = setup();
    store.users.set('0123456789abcdef01234567', { email: 'a@b.fr' });
    store.facts.push({
      _id: 'e1',
      type: 'account.signed_up',
      occurredAt: NOW,
      recordedAt: NOW,
      payload: { userId: '0123456789abcdef01234567', language: 'FR' },
      relay: 'queue',
    });
    const wait = 2 * HEARTBEAT_MAX_AGE_MS;
    vi.mocked(deps.post).mockResolvedValueOnce({ kind: 'not_sent', detail: 'HTTP 429', retryAfterMs: wait });
    await service.onApplicationBootstrap();
    await vi.advanceTimersByTimeAsync(0);
    const afterTick = beat.mock.calls.length;
    await vi.advanceTimersByTimeAsync(wait - 1);
    expect(readFacts).toHaveBeenCalledTimes(1);
    expect(beat.mock.calls.length - afterTick).toBeGreaterThanOrEqual(Math.floor((wait - 1) / KEEPALIVE_MS));
    expect(KEEPALIVE_MS).toBeLessThan(HEARTBEAT_MAX_AGE_MS);
    await service.onModuleDestroy();
  });

  it('bat après chaque pause entre deux posts d\u2019un passage long', async () => {
    const { store, deps, beat, service } = setup();
    for (const id of ['a', 'b', 'c']) {
      store.users.set('0123456789abcdef01234567', { email: 'a@b.fr' });
      store.facts.push({
        _id: id,
        type: 'account.signed_up',
        occurredAt: NOW,
        recordedAt: NOW,
        payload: { userId: '0123456789abcdef01234567', language: 'FR' },
        relay: 'queue',
      });
    }
    await service.onApplicationBootstrap();
    await vi.advanceTimersByTimeAsync(0);
    expect(deps.post).toHaveBeenCalledTimes(3);
    // démarrage + 3 faits traités + fin de passage
    expect(beat).toHaveBeenCalledTimes(5);
    await service.onModuleDestroy();
  });

  it('bat pendant un passage long de faits écartés, sans aucun post', async () => {
    const { store, deps, beat, service } = setup();
    const old = new Date(NOW.getTime() - 48 * 3600_000);
    for (const id of ['s1', 's2', 's3']) {
      store.facts.push({
        _id: id,
        type: 'account.signed_up',
        occurredAt: old,
        recordedAt: NOW,
        payload: { userId: '0123456789abcdef01234567', language: 'FR' },
        relay: 'queue',
      });
    }
    await service.onApplicationBootstrap();
    await vi.advanceTimersByTimeAsync(0);
    expect(deps.post).not.toHaveBeenCalled();
    expect(beat).toHaveBeenCalledTimes(5);
    await service.onModuleDestroy();
  });

  it('ne bat pas pour les faits déjà réglés relus par la fenêtre de recouvrement', async () => {
    const { store, beat, service } = setup();
    store.facts.push({
      _id: 'r1',
      type: 'account.signed_up',
      occurredAt: NOW,
      recordedAt: NOW,
      payload: { userId: '0123456789abcdef01234567', language: 'FR' },
      relay: 'queue',
    });
    await store.claim({ id: 'r1', type: 'account.signed_up', recordedAt: NOW }, 'processing');
    await store.settle('r1', 'sent');
    await service.onApplicationBootstrap();
    await vi.advanceTimersByTimeAsync(0);
    // démarrage + fin de passage seulement
    expect(beat).toHaveBeenCalledTimes(2);
    await service.onModuleDestroy();
  });

  it('ne bat plus pendant un passage bloqué sur Mongo : le HEALTHCHECK le voit', async () => {
    const { beat, readFacts, service } = setup();
    readFacts.mockImplementationOnce(() => new Promise(() => {}));
    await service.onApplicationBootstrap();
    await vi.advanceTimersByTimeAsync(0);
    const before = beat.mock.calls.length;
    await vi.advanceTimersByTimeAsync(10 * KEEPALIVE_MS);
    expect(beat.mock.calls.length).toBe(before);
  });

  it('un battement qui rejette ne casse ni le fil ni le passage', async () => {
    const { beat, log, readFacts, service } = setup();
    beat.mockRejectedValue(new Error('disque plein'));
    await service.onApplicationBootstrap();
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(readFacts).toHaveBeenCalledTimes(2);
    expect(log.error).toHaveBeenCalledWith('battement en échec : disque plein');
    await service.onModuleDestroy();
  });

  it('une alerte qui échoue ne tue pas la boucle', async () => {
    const { alerts, log, readFacts, service } = setup();
    readFacts.mockRejectedValueOnce(new Error('Mongo injoignable'));
    alerts.raise.mockRejectedValueOnce(new Error('Slack coupé'));
    await service.onApplicationBootstrap();
    await vi.advanceTimersByTimeAsync(HALT_DELAY_MS);
    expect(log.error).toHaveBeenCalledWith('alerte non postée : Slack coupé');
    expect(readFacts).toHaveBeenCalledTimes(2);
    await service.onModuleDestroy();
  });

  it('un passage en échec alerte sans citer le message, puis réessaie après la pause', async () => {
    const { alerts, log, readFacts, service } = setup();
    readFacts.mockRejectedValueOnce(Object.assign(new Error('connexion à cluster0.mongodb.test perdue'), { name: 'MongoNetworkError' }));
    await service.onApplicationBootstrap();
    await vi.advanceTimersByTimeAsync(0);
    expect(log.error).toHaveBeenCalledWith(expect.stringContaining('cluster0.mongodb.test'));
    expect(alerts.raise).toHaveBeenCalledWith('feed:error', expect.any(String), [
      'MongoNetworkError — détail dans les journaux du conteneur',
    ]);

    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(readFacts).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(HALT_DELAY_MS - POLL_MS);
    expect(readFacts).toHaveBeenCalledTimes(2);
    expect(alerts.clear).toHaveBeenCalledWith('feed:error');
    await service.onModuleDestroy();
  });

  it('une erreur qui n’est pas une Error est journalisée telle quelle', async () => {
    const { log, readFacts, service } = setup();
    readFacts.mockRejectedValueOnce('boom');
    await service.onApplicationBootstrap();
    await vi.advanceTimersByTimeAsync(0);
    expect(log.error).toHaveBeenCalledWith('passage du fil en échec : boom');
    await service.onModuleDestroy();
  });

  it('un fil arrêté par Slack reprend après le délai demandé', async () => {
    const { store, deps, readFacts, service } = setup();
    store.users.set('0123456789abcdef01234567', { email: 'a@b.fr' });
    store.facts.push({
      _id: 'e1',
      type: 'account.signed_up',
      occurredAt: NOW,
      recordedAt: NOW,
      payload: { userId: '0123456789abcdef01234567', language: 'FR' },
      relay: 'queue',
    });
    vi.mocked(deps.post).mockResolvedValueOnce({ kind: 'not_sent', detail: 'HTTP 429', retryAfterMs: 90_000 });
    await service.onApplicationBootstrap();
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(89_999);
    expect(readFacts).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(readFacts).toHaveBeenCalledTimes(2);
    await service.onModuleDestroy();
  });

  it('l’arrêt attend le passage en cours et ne relance plus rien', async () => {
    const { readFacts, service } = setup();
    let release = () => {};
    readFacts.mockImplementationOnce(() => new Promise((resolve) => (release = () => resolve([]))));
    await service.onApplicationBootstrap();
    await vi.advanceTimersByTimeAsync(0);
    const stopped = service.onModuleDestroy();
    let done = false;
    void stopped.then(() => (done = true));
    await vi.advanceTimersByTimeAsync(0);
    expect(done).toBe(false);
    release();
    await stopped;
    await vi.advanceTimersByTimeAsync(POLL_MS * 3);
    expect(readFacts).toHaveBeenCalledTimes(1);
  });
});
