import type { Db } from 'mongodb';
import { describe, expect, it, vi } from 'vitest';
import { AssistantStore, DAY_MAX, HOUR_MAX, JOURNAL_TTL_S, MONTHLY, periodEnd, type JournalEntry } from './store';

type Doc = Record<string, unknown> & { _id: string };
type Update = { $inc?: Record<string, number>; $setOnInsert?: Record<string, unknown>; $set?: Record<string, unknown> };

/** Une collection en mémoire : le sous-ensemble d'opérations du store, avec la sémantique Mongo de `$inc` et d'upsert. */
function memoryCollection() {
  const docs = new Map<string, Doc>();
  const matches = (doc: Doc, filter: Record<string, unknown>) =>
    Object.entries(filter).every(([key, want]) => (key === '_id' && want && typeof want === 'object' && '$in' in want ? (want.$in as string[]).includes(doc._id) : doc[key] === want));
  const apply = (doc: Doc, { $inc = {}, $set = {} }: Update) => {
    for (const [key, by] of Object.entries($inc)) doc[key] = ((doc[key] as number | undefined) ?? 0) + by;
    Object.assign(doc, $set);
  };
  return {
    docs,
    createIndex: vi.fn<() => Promise<string>>(async () => 'ok'),
    insertOne: vi.fn<(doc: unknown) => Promise<{ acknowledged: boolean; doc: unknown }>>(async (doc) => ({ acknowledged: true, doc })),
    findOne: async ({ _id }: { _id: string }) => docs.get(_id) ?? null,
    findOneAndUpdate: async ({ _id }: { _id: string }, update: Update) => {
      const doc = docs.get(_id) ?? { _id, ...update.$setOnInsert };
      apply(doc, update);
      docs.set(_id, doc);
      return { ...doc };
    },
    updateOne: async (filter: Record<string, unknown>, update: Update) => {
      const doc = [...docs.values()].find((candidate) => matches(candidate, filter));
      if (doc) apply(doc, update);
      return { modifiedCount: doc ? 1 : 0 };
    },
    updateMany: async (filter: Record<string, unknown>, update: Update) => {
      const hit = [...docs.values()].filter((candidate) => matches(candidate, filter));
      hit.forEach((doc) => apply(doc, update));
      return { modifiedCount: hit.length };
    },
  };
}

function setup() {
  const collections = { assistant_quota: memoryCollection(), assistant_budget: memoryCollection(), assistant_journal: memoryCollection() };
  const db = { collection: (name: keyof typeof collections) => collections[name] } as unknown as Db;
  return { store: new AssistantStore(db), ...collections };
}

const NOW = new Date('2026-11-05T10:15:00Z');
const at = (iso: string) => new Date(iso);
const turn = (requestId: string, retry = false) => ({ requestId, request: 'tempo 90', retry });

describe('AssistantStore', () => {
  it('index : expiration des compteurs, journal gardé 30 jours', async () => {
    const { store, assistant_quota, assistant_journal } = setup();
    await store.ensureIndexes();
    expect(assistant_quota.createIndex).toHaveBeenCalledWith({ expiresAt: 1 }, { expireAfterSeconds: 0 });
    expect(assistant_journal.createIndex).toHaveBeenCalledWith({ at: 1 }, { expireAfterSeconds: JOURNAL_TTL_S });
    expect(JOURNAL_TTL_S).toBe(2_592_000);
  });

  it('quota par plan, remis à zéro avec les crédits de transcription', async () => {
    expect(MONTHLY).toEqual({ free: 10, solo: 100, galaxy: 500, universe: 2000 });
    const RECHARGE = '2026-11-18T09:30:00.000Z';
    const { store } = setup();
    expect(await store.quota('u', 'solo', RECHARGE, NOW)).toEqual({ plan: 'solo', limit: 100, used: 0, renewsAt: RECHARGE });
    await store.count('u', turn('r1'), RECHARGE, NOW);
    await store.count('u', turn('r2'), RECHARGE, NOW);
    expect(await store.quota('u', 'solo', RECHARGE, NOW)).toMatchObject({ used: 2 });
    // Changement de plan sans changer de date de recharge : le compteur entamé reste.
    expect(await store.quota('u', 'galaxy', RECHARGE, NOW)).toEqual({ plan: 'galaxy', limit: 500, used: 2, renewsAt: RECHARGE });
    // Le HUB a rechargé : nouvelle date, compteur neuf.
    expect(await store.quota('u', 'solo', '2026-12-18T09:30:00.000Z', at('2026-11-18T09:31:00Z'))).toMatchObject({ used: 0 });
    expect(await store.quota('autre', 'solo', RECHARGE, NOW)).toMatchObject({ used: 0 });
  });

  it('sans recharge (gratuit, essai, pause) : le 1er du mois (UTC)', async () => {
    expect(periodEnd(null, NOW)).toEqual(at('2026-12-01T00:00:00Z'));
    expect(periodEnd(null, at('2026-12-31T23:59:59Z'))).toEqual(at('2027-01-01T00:00:00Z'));
    const { store } = setup();
    expect(await store.quota('u', 'free', null, NOW)).toEqual({ plan: 'free', limit: 10, used: 0, renewsAt: '2026-12-01T00:00:00.000Z' });
  });

  it('une demande et son nouvel essai comptent une fois', async () => {
    const { store, assistant_quota } = setup();
    const RECHARGE = '2026-11-18T09:30:00.000Z';
    expect(await store.retrying('u', { requestId: 'r1', request: 'tempo 90' })).toBe(false);
    expect(await store.count('u', turn('r1'), RECHARGE, NOW)).toBe(1);
    expect(await store.retrying('u', { requestId: 'r1', request: 'tempo 90' })).toBe(true);
    expect(await store.count('u', turn('r1', true), RECHARGE, NOW)).toBe(1);
    expect(await store.count('u', turn('r2'), RECHARGE, NOW)).toBe(2);
    // Gardé un mois après la recharge : une recharge en retard ne remet pas à zéro.
    expect(assistant_quota.docs.get('u:p:2026-11-18T09:30:00.000Z')!.expiresAt).toEqual(at('2026-12-18T09:30:00Z'));
    expect(assistant_quota.docs.get('u:r:r1')!.expiresAt).toEqual(at('2026-11-06T10:15:00Z'));
  });

  it('un identifiant rejoué hors nouvel essai, pour une autre demande ou une 3e fois compte à nouveau', async () => {
    const { store } = setup();
    expect(await store.count('u', turn('r1'), null, NOW)).toBe(1);
    expect(await store.count('u', turn('r1'), null, NOW)).toBe(2);
    expect(await store.count('u', turn('r2'), null, NOW)).toBe(3);
    expect(await store.retrying('u', { requestId: 'r2', request: 'autre chose' })).toBe(false);
    expect(await store.count('u', { ...turn('r2', true), request: 'autre chose' }, null, NOW)).toBe(4);
    expect(await store.count('u', turn('r3'), null, NOW)).toBe(5);
    expect(await store.count('u', turn('r3', true), null, NOW)).toBe(5);
    expect(await store.retrying('u', { requestId: 'r3', request: 'tempo 90' })).toBe(false);
    expect(await store.count('u', turn('r3', true), null, NOW)).toBe(6);
  });

  it('30 appels par heure et 100 par jour ; le refusé ne consomme rien', async () => {
    expect([HOUR_MAX, DAY_MAX]).toEqual([30, 100]);
    const { store, assistant_quota } = setup();
    for (let index = 0; index < HOUR_MAX; index++) expect(await store.throttle('u', NOW)).toBeNull();
    expect(await store.throttle('u', NOW)).toEqual({ reason: 'quota_hour', resetsAt: at('2026-11-05T11:00:00Z') });
    expect(assistant_quota.docs.get('u:d:2026-11-05')!.count).toBe(30);
    expect(assistant_quota.docs.get('u:h:2026-11-05T10')!.expiresAt).toEqual(at('2026-11-05T12:15:00Z'));
    for (let hour = 11; hour < 21; hour++) for (let index = 0; index < 7; index++) await store.throttle('u', at(`2026-11-05T${hour}:00:00Z`));
    expect(assistant_quota.docs.get('u:d:2026-11-05')!.count).toBe(DAY_MAX);
    expect(await store.throttle('u', at('2026-11-05T21:00:00Z'))).toEqual({ reason: 'quota_day', resetsAt: at('2026-11-06T00:00:00Z') });
    // Le jour, compté en premier, refuse : l'heure n'est pas entamée.
    expect(assistant_quota.docs.has('u:h:2026-11-05T21')).toBe(false);
    expect(await store.throttle('u', at('2026-11-06T00:00:00Z'))).toBeNull();
    expect(await store.throttle('autre', at('2026-11-05T21:00:00Z'))).toBeNull();
  });

  it('budget : cumule le mois, alerte une seule fois au franchissement', async () => {
    const { store } = setup();
    expect(await store.spent(NOW)).toBe(0);
    expect(await store.spend(30, NOW, 40)).toBe(false);
    expect(await store.spend(15, NOW, 40)).toBe(true);
    expect(await store.spend(1, NOW, 40)).toBe(false);
    expect(await store.spent(NOW)).toBe(46);
    expect(await store.spent(at('2026-12-01T00:00:00Z'))).toBe(0);
  });

  it('journal : un document par tour', async () => {
    const { store, assistant_journal } = setup();
    const entry: JournalEntry = { at: NOW, userId: 'u', catalogVersion: '2e3be3ac', model: 'm', usage: null, costUsd: 0, latencyMs: 3, result: 'provider_error', code: 'HTTP 500', request: 'tempo 90' };
    await store.record(entry);
    expect(assistant_journal.insertOne).toHaveBeenCalledWith(entry);
  });
});
