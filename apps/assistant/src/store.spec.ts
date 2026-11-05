import type { Db } from 'mongodb';
import { describe, expect, it, vi } from 'vitest';
import { AssistantStore, JOURNAL_TTL_S, QUOTAS, type JournalEntry } from './store';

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

describe('AssistantStore', () => {
  it('index : expiration des compteurs, journal gardé 30 jours', async () => {
    const { store, assistant_quota, assistant_journal } = setup();
    await store.ensureIndexes();
    expect(assistant_quota.createIndex).toHaveBeenCalledWith({ expiresAt: 1 }, { expireAfterSeconds: 0 });
    expect(assistant_journal.createIndex).toHaveBeenCalledWith({ at: 1 }, { expireAfterSeconds: JOURNAL_TTL_S });
    expect(JOURNAL_TTL_S).toBe(2_592_000);
  });

  it('gratuit : 20 tours par jour ; le refusé ne consomme rien', async () => {
    const { store, assistant_quota } = setup();
    for (let index = 0; index < QUOTAS.free.day; index++) expect(await store.take('u', 'free', at(`2026-11-05T${String(index).padStart(2, '0')}:00:00Z`))).toBe(true);
    expect(await store.take('u', 'free', at('2026-11-05T21:00:00Z'))).toBe(false);
    expect(assistant_quota.docs.get('u:d:2026-11-05')!.count).toBe(20);
    // Le jour, compté en premier, refuse : l'heure n'est pas entamée.
    expect(assistant_quota.docs.has('u:h:2026-11-05T21')).toBe(false);
    expect(await store.take('u', 'free', at('2026-11-06T00:00:00Z'))).toBe(true);
    expect(await store.take('autre', 'free', at('2026-11-05T21:00:00Z'))).toBe(true);
  });

  it('payant : 200 par jour, mais 30 par heure', async () => {
    const { store, assistant_quota } = setup();
    for (let index = 0; index < QUOTAS.paid.hour; index++) expect(await store.take('u', 'paid', NOW)).toBe(true);
    expect(await store.take('u', 'paid', NOW)).toBe(false);
    expect(assistant_quota.docs.get('u:d:2026-11-05')!.count).toBe(30);
    expect(assistant_quota.docs.get('u:h:2026-11-05T10')!.expiresAt).toEqual(at('2026-11-05T12:15:00Z'));
    expect(await store.take('u', 'paid', at('2026-11-05T11:00:00Z'))).toBe(true);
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
