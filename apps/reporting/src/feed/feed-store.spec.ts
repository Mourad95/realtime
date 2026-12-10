import { ObjectId, type Db } from 'mongodb';
import { describe, expect, it, vi } from 'vitest';
import { FEED_FACT_TYPES } from './feed-fact';
import { FEED_POSTS_TTL_SECONDS, MongoFeedStore } from './feed-store';

/** Une collection factice qui note ses appels ; `find` renvoie `rows`. */
function fakeCollection(rows: unknown[] = []) {
  const cursor = {
    sort: vi.fn<(spec: unknown) => unknown>(),
    limit: vi.fn<(n: number) => unknown>(),
    toArray: vi.fn<() => Promise<unknown[]>>(async () => rows),
  };
  cursor.sort.mockReturnValue(cursor);
  cursor.limit.mockReturnValue(cursor);
  return {
    cursor,
    find: vi.fn<(filter: unknown, options?: unknown) => typeof cursor>(() => cursor),
    findOne: vi.fn<(filter: unknown, options?: unknown) => Promise<unknown>>(async () => rows[0] ?? null),
    insertOne: vi.fn<(doc: unknown) => Promise<unknown>>(async () => ({})),
    updateOne: vi.fn<(filter: unknown, update: unknown, options?: unknown) => Promise<unknown>>(async () => ({})),
    deleteOne: vi.fn<(filter: unknown) => Promise<unknown>>(async () => ({})),
    createIndex: vi.fn<(spec: unknown, options?: unknown) => Promise<string>>(async () => 'ok'),
  };
}

type FakeCollection = ReturnType<typeof fakeCollection>;

function fakeDb(collections: Record<string, FakeCollection>): Db {
  return { collection: (name: string) => collections[name] } as unknown as Db;
}

const NOW = new Date('2026-10-19T10:00:00Z');

function setup(rows: Partial<Record<'facts' | 'users' | 'feed_posts' | 'feed_checkpoint', unknown[]>> = {}) {
  const facts = fakeCollection(rows.facts);
  const users = fakeCollection(rows.users);
  const posts = fakeCollection(rows.feed_posts);
  const checkpoints = fakeCollection(rows.feed_checkpoint);
  const store = new MongoFeedStore(
    fakeDb({ facts, users }),
    fakeDb({ feed_posts: posts, feed_checkpoint: checkpoints }),
    () => NOW,
  );
  return { store, facts, users, posts, checkpoints };
}

const entry = { id: 'e1', type: 'account.signed_up', recordedAt: NOW };

describe('MongoFeedStore', () => {
  it('lit les faits de compte en queue après le curseur, dans l’ordre du journal', async () => {
    const { store, facts } = setup({ facts: [{ _id: 'e1' }] });
    expect(await store.readFacts({ recordedAt: NOW, id: 'e0' }, 10, null)).toEqual([{ _id: 'e1' }]);
    expect(facts.find).toHaveBeenCalledWith({
      $and: [
        { $or: [{ recordedAt: { $gt: NOW } }, { recordedAt: NOW, _id: { $gt: 'e0' } }] },
        { $or: [{ type: { $in: [...FEED_FACT_TYPES] }, relay: 'queue' }, { type: 'giftcard.sold' }] },
      ],
    });
    expect(facts.cursor.sort).toHaveBeenCalledWith({ recordedAt: 1, _id: 1 });
    expect(facts.cursor.limit).toHaveBeenCalledWith(10);
  });

  it('ajoute les store.event écrits dès la date de début, sans filtre de relais', async () => {
    const { store, facts } = setup();
    const since = new Date('2026-10-19T09:00:00Z');
    await store.readFacts({ recordedAt: NOW, id: '' }, 10, since);
    expect(facts.find).toHaveBeenCalledWith({
      $and: [
        { $or: [{ recordedAt: { $gt: NOW } }, { recordedAt: NOW, _id: { $gt: '' } }] },
        {
          $or: [
            { type: { $in: [...FEED_FACT_TYPES] }, relay: 'queue' },
            { type: 'giftcard.sold' },
            { type: 'store.event', recordedAt: { $gte: since } },
          ],
        },
      ],
    });
  });

  it('le début des store.event se lit et se pose sans écraser une date déjà posée', async () => {
    const { store, checkpoints } = setup({ feed_checkpoint: [{ _id: 'feed_store_events_since', recordedAt: NOW }] });
    expect(await store.loadStoreEventsSince()).toEqual(NOW);
    expect(checkpoints.findOne).toHaveBeenCalledWith({ _id: 'feed_store_events_since' });
    await store.saveStoreEventsSince(NOW);
    expect(checkpoints.updateOne).toHaveBeenCalledWith(
      { _id: 'feed_store_events_since' },
      { $setOnInsert: { recordedAt: NOW } },
      { upsert: true },
    );
  });

  it('sans date posée, le début des store.event est null', async () => {
    expect(await setup().store.loadStoreEventsSince()).toBeNull();
  });

  it('settledIds : rien à lire pour une page vide', async () => {
    const { store, posts } = setup({ feed_posts: [{ _id: 'e1' }] });
    expect(await store.settledIds([])).toEqual(new Set());
    expect(posts.find).not.toHaveBeenCalled();
    expect(await store.settledIds(['e1', 'e2'])).toEqual(new Set(['e1']));
    expect(posts.find).toHaveBeenCalledWith({ _id: { $in: ['e1', 'e2'] } }, { projection: { _id: 1 } });
  });

  it('claim insère sous l’eventId, avec la raison s’il y en a une', async () => {
    const { store, posts } = setup();
    expect(await store.claim(entry, 'processing')).toBe(true);
    expect(posts.insertOne).toHaveBeenCalledWith({ _id: 'e1', status: 'processing', type: entry.type, recordedAt: NOW, at: NOW });
    await store.claim(entry, 'skipped', 'stale');
    expect(posts.insertOne).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'skipped', reason: 'stale' }));
  });

  it('claim : une clé en double veut dire déjà réglé, toute autre erreur remonte', async () => {
    const { store, posts } = setup();
    posts.insertOne.mockRejectedValueOnce(Object.assign(new Error('E11000'), { code: 11000 }));
    expect(await store.claim(entry, 'processing')).toBe(false);
    posts.insertOne.mockRejectedValueOnce(new Error('réseau'));
    await expect(store.claim(entry, 'processing')).rejects.toThrow('réseau');
  });

  it('settle et release', async () => {
    const { store, posts } = setup();
    await store.settle('e1', 'sent');
    expect(posts.updateOne).toHaveBeenCalledWith({ _id: 'e1' }, { $set: { status: 'sent', at: NOW } });
    await store.settle('e1', 'failed', 'HTTP 400');
    expect(posts.updateOne).toHaveBeenLastCalledWith({ _id: 'e1' }, { $set: { status: 'failed', reason: 'HTTP 400', at: NOW } });
    await store.release('e1');
    expect(posts.deleteOne).toHaveBeenCalledWith({ _id: 'e1', status: 'processing' });
  });

  it('le point de reprise ne fait qu’avancer', async () => {
    const { store, checkpoints } = setup();
    expect(await store.loadCheckpoint()).toBeNull();
    await store.saveCheckpoint(NOW);
    expect(checkpoints.updateOne).toHaveBeenCalledWith({ _id: 'feed' }, { $max: { recordedAt: NOW } }, { upsert: true });
    checkpoints.findOne.mockResolvedValueOnce({ _id: 'feed', recordedAt: NOW });
    expect(await store.loadCheckpoint()).toEqual(NOW);
  });

  it('lit l’utilisateur par son ObjectId, adresse et exclusion seules', async () => {
    const { store, users } = setup({ users: [{ email: 'a@b.fr' }] });
    const id = '0123456789abcdef01234567';
    expect(await store.findUser(id)).toEqual({ email: 'a@b.fr' });
    expect(users.findOne).toHaveBeenCalledWith({ _id: new ObjectId(id) }, { projection: { _id: 0, email: 1, marketingExcluded: 1, isInternal: 1 } });
  });

  it('liste les réservations sans issue', async () => {
    const { store, posts } = setup({ feed_posts: [{ _id: 'e1' }] });
    expect(await store.processingIds()).toEqual(['e1']);
    expect(posts.find).toHaveBeenCalledWith({ status: 'processing' }, { projection: { _id: 1 } });
  });

  it('pose ses index : expiration à 90 jours et réservations ouvertes', async () => {
    const { store, posts, facts } = setup();
    await store.ensureIndexes();
    expect(posts.createIndex).toHaveBeenCalledWith({ at: 1 }, { name: 'feed_posts_ttl', expireAfterSeconds: FEED_POSTS_TTL_SECONDS });
    expect(posts.createIndex).toHaveBeenCalledWith(
      { status: 1 },
      { name: 'feed_posts_processing', partialFilterExpression: { status: 'processing' } },
    );
    expect(facts.createIndex).not.toHaveBeenCalled();
  });
});
