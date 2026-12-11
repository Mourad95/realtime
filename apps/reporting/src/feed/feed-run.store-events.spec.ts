import { describe, expect, it, vi } from 'vitest';
import { MemoryFeedStore } from '../../test/memory-feed-store';
import type { SlackMessage } from '../slack/slack-webhook';
import { FEED_MAX_AGE_MS, runFeedTick, type FeedAlerts, type FeedDeps } from './feed-run';
import type { RawFact } from './feed-store';

const USER = '0123456789abcdef01234567';
const DEPLOY = new Date('2026-10-21T08:00:00Z');
const after = (seconds: number) => new Date(DEPLOY.getTime() + seconds * 1000);

function storeEvent(id: string, recordedAt: Date, payload: Record<string, unknown> = {}, extra: Record<string, unknown> = {}): RawFact {
  return {
    _id: id,
    type: 'store.event',
    occurredAt: recordedAt,
    recordedAt,
    relay: 'journal',
    payload: { store: 'apple', kind: 'DID_RENEW', externalEventId: id, sandbox: false, b2b: false, userId: USER, ...payload },
    ...extra,
  };
}

function setup(facts: RawFact[], options: { storeEvents?: boolean; checkpoint?: Date | null } = {}) {
  let clock = DEPLOY;
  const store = new MemoryFeedStore(facts);
  store.checkpoint = options.checkpoint === undefined ? new Date(DEPLOY.getTime() - 600_000) : options.checkpoint;
  store.users.set(USER, { email: 'a@b.fr' });
  const posted: (string | SlackMessage)[] = [];
  const alerts = { raise: vi.fn<FeedAlerts['raise']>(async () => {}), clear: vi.fn<FeedAlerts['clear']>() };
  const deps: FeedDeps = {
    store,
    post: async (message) => {
      posted.push(message);
      return { kind: 'sent' };
    },
    alerts,
    prefix: '',
    envTag: 'PROD',
    storeEvents: options.storeEvents ?? true,
    now: () => clock,
    sleep: async () => {},
  };
  const tick = () => runFeedTick(deps, new AbortController().signal);
  const advance = (seconds: number) => void (clock = after(seconds));
  /** Le déploiement a eu lieu : un premier passage pose la date de début, puis la suite arrive au journal. */
  const primed = async (...later: RawFact[]) => {
    await tick();
    advance(60);
    store.facts.push(...later);
  };
  return { store, posted, alerts, deps, tick, advance, primed };
}

const textOf = (message: string | SlackMessage | undefined) => (typeof message === 'string' ? message : (message?.text ?? ''));

describe('le fil et les store.event', () => {
  it('annonce une notification store, au format de buildPayload (hub/api)', async () => {
    const { store, posted, tick, primed } = setup([]);
    await primed(storeEvent('s1', after(30)));
    await tick();
    expect(posted).toHaveLength(1);
    expect(textOf(posted[0])).toBe('🔁 Renouvellement (rebill) — a@b.fr');
    expect(posted[0]).toMatchObject({ attachments: [{ color: '#36a64f' }] });
    expect(store.posts.get('s1')?.status).toBe('sent');
    expect(store.checkpoint).toEqual(after(30));
  });

  it('écarte la notification d’un compte interne : un achat de test n’est pas une vente', async () => {
    const { store, posted, tick, primed } = setup([]);
    store.users.set(USER, { email: 'a@b.fr', isInternal: true });
    await primed(storeEvent('s1', after(30)));
    await tick();
    expect(posted).toHaveLength(0);
    expect(store.posts.get('s1')).toMatchObject({ status: 'skipped', reason: 'internal_account' });
  });

  describe('en préprod, sur le topic Google partagé avec la prod', () => {
    const orphan = { store: 'google', orphan: true, userId: undefined };

    it('écarte une notification réelle sans compte, écho de la prod', async () => {
      const { store, posted, deps, tick, primed } = setup([]);
      deps.envTag = 'PREPROD';
      await primed(storeEvent('echo', after(30), orphan));
      await tick();
      expect(posted).toHaveLength(0);
      expect(store.posts.get('echo')).toMatchObject({ status: 'skipped', reason: 'prod_echo' });
    });

    it('annonce une notification Apple réelle sans compte : Apple n’alimente pas les deux environnements', async () => {
      const { store, posted, deps, tick, primed } = setup([]);
      deps.envTag = 'PREPROD';
      await primed(storeEvent('apple', after(30), { store: 'apple', orphan: true, userId: undefined }));
      await tick();
      expect(textOf(posted[0])).toBe('🔁 [PREPROD] Renouvellement (rebill) — (no email)');
      expect(store.posts.get('apple')?.status).toBe('sent');
    });

    it('annonce un achat de test sans compte', async () => {
      const { posted, deps, tick, primed } = setup([]);
      deps.envTag = 'PREPROD';
      await primed(storeEvent('test', after(30), { ...orphan, sandbox: true }));
      await tick();
      expect(textOf(posted[0])).toBe('🔁 [PREPROD] Renouvellement (rebill) — (no email)');
    });

    it('annonce une notification rattachée à un compte de la préprod', async () => {
      const { posted, deps, tick, primed } = setup([]);
      deps.envTag = 'PREPROD';
      await primed(storeEvent('compte', after(30), { store: 'google' }));
      await tick();
      expect(textOf(posted[0])).toBe('🔁 [PREPROD] Renouvellement (rebill) — a@b.fr');
    });
  });

  it('en prod, une notification réelle sans compte reste annoncée', async () => {
    const { posted, tick, primed } = setup([]);
    await primed(storeEvent('orpheline', after(30), { store: 'google', orphan: true, userId: undefined }));
    await tick();
    expect(textOf(posted[0])).toBe('🔁 Renouvellement (rebill) — (no email)');
  });

  it('premier passage : aucun store.event antérieur n’est annoncé, même récent, et la date de début est posée', async () => {
    const { store, posted, tick } = setup([storeEvent('avant-1', after(-3600)), storeEvent('avant-2', after(-1))]);
    expect(await tick()).toEqual({ kind: 'done' });
    expect(store.storeEventsSince).toEqual(DEPLOY);
    expect(posted).toHaveLength(0);
    expect([...store.posts.keys()]).toEqual([]);
  });

  it('un point de reprise ancien ne ramène pas les store.event de la veille', async () => {
    const stale = new Date(DEPLOY.getTime() - 3 * 24 * 3600_000);
    const { posted, tick, primed } = setup([storeEvent('hier', after(-20 * 3600))], { checkpoint: stale });
    await primed();
    await tick();
    expect(posted).toHaveLength(0);
  });

  it('la date de début ne bouge plus aux passages suivants ni après un redémarrage', async () => {
    const { store, deps, tick, primed } = setup([]);
    await primed();
    await tick();
    await runFeedTick({ ...deps, now: () => after(7200) }, new AbortController().signal);
    expect(store.storeEventsSince).toEqual(DEPLOY);
    expect(store.storeEventsReads.every((since) => since?.getTime() === DEPLOY.getTime())).toBe(true);
  });

  it('drapeau fermé : les store.event ne sont ni lus ni annoncés, aucune date posée', async () => {
    const { store, posted, tick, primed } = setup([], { storeEvents: false });
    await primed(storeEvent('s1', after(90)));
    await tick();
    expect(posted).toHaveLength(0);
    expect(store.storeEventsSince).toBeNull();
    expect(store.storeEventsReads.every((since) => since === null)).toBe(true);
  });

  it('une même notification rejouée n’est annoncée qu’une fois', async () => {
    const { posted, tick, primed, store } = setup([]);
    await primed(storeEvent('s1', after(90)));
    await tick();
    store.checkpoint = after(-600);
    await tick();
    expect(posted).toHaveLength(1);
  });

  it('un fait de plus de 24 h n’est plus annoncé', async () => {
    const old = storeEvent('vieux', after(90), {}, { occurredAt: new Date(after(60).getTime() - FEED_MAX_AGE_MS - 1) });
    const { store, posted, tick, primed } = setup([]);
    await primed(old);
    await tick();
    expect(posted).toHaveLength(0);
    expect(store.posts.get('vieux')).toMatchObject({ status: 'skipped', reason: 'stale' });
  });

  it('annonce comme hub/api : sans garde du sujet, adresse « — » si le compte est inconnu', async () => {
    const { posted, tick, primed, store } = setup([]);
    store.users.set(USER, { email: 'a@b.fr', marketingExcluded: true });
    await primed(
      storeEvent('excluded', after(70)),
      storeEvent('inconnu', after(80), { userId: 'fedcba9876543210fedcba98' }),
      storeEvent('sans-id', after(90), { userId: undefined }),
    );
    await tick();
    expect(posted.map(textOf)).toEqual([
      '🔁 Renouvellement (rebill) — a@b.fr',
      '🔁 Renouvellement (rebill) — (no email)',
      '🔁 Renouvellement (rebill) — (no email)',
    ]);
  });

  it('une notification sandbox garde son étiquette [PREPROD], même en prod', async () => {
    const { posted, tick, primed } = setup([]);
    await primed(storeEvent('sb', after(70), { sandbox: true }));
    await tick();
    expect(textOf(posted[0])).toContain('[PREPROD]');
  });

  it('en préprod, l’étiquette du message vient de l’environnement', async () => {
    const { posted, deps, primed } = setup([]);
    await primed(storeEvent('s1', after(70)));
    await runFeedTick({ ...deps, now: () => after(60), envTag: 'PREPROD' }, new AbortController().signal);
    expect(textOf(posted[0])).toContain('[PREPROD]');
  });

  it('un store.event hors contrat est écarté avec une alerte, le fil continue', async () => {
    const { store, posted, alerts, tick, primed } = setup([]);
    await primed(storeEvent('mauvais', after(70), { store: 'amazon' }), storeEvent('bon', after(80)));
    await tick();
    expect(store.posts.get('mauvais')).toMatchObject({ status: 'skipped', reason: 'invalid' });
    expect(alerts.raise).toHaveBeenCalledWith('feed:invalid', expect.any(String), ['mauvais (store.event)']);
    expect(posted).toHaveLength(1);
  });
});
