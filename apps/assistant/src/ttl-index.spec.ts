import type { Collection, Document } from 'mongodb';
import { describe, expect, it, vi } from 'vitest';
import { ensureTtlIndex } from './ttl-index';

const mongoError = (code: number) => Object.assign(new Error(`code ${code}`), { code });

function fakeCollection({ createFailures = [] as unknown[], dropFailure = undefined as unknown, existing = [{ name: 'updatedAt_1', key: { updatedAt: 1 } }] as Document[] } = {}) {
  const createIndex = vi.fn<(key: Document, options?: Document) => Promise<string>>(async () => {
    const failure = createFailures.shift();
    if (failure) throw failure;
    return 'updatedAt_1';
  });
  const dropIndex = vi.fn<(name: string) => Promise<void>>(async () => {
    if (dropFailure) throw dropFailure;
  });
  const indexes = vi.fn<() => Promise<Document[]>>(async () => existing);
  const collection = { createIndex, dropIndex, indexes } as unknown as Collection<Document>;
  return { collection, createIndex, dropIndex, indexes };
}

const THIRTY_DAYS = 30 * 24 * 3600;

describe('ensureTtlIndex', () => {
  it('index absent ou déjà à la bonne durée : un seul createIndex, rien n’est retiré', async () => {
    const one = fakeCollection();
    await ensureTtlIndex(one.collection, { updatedAt: 1 }, THIRTY_DAYS);
    expect(one.createIndex.mock.calls).toEqual([[{ updatedAt: 1 }, { expireAfterSeconds: THIRTY_DAYS }]]);
    expect(one.dropIndex).not.toHaveBeenCalled();
  });

  it('index posé avec une autre durée (code 85) : retiré par son nom puis reposé à la nouvelle durée', async () => {
    const one = fakeCollection({
      createFailures: [mongoError(85)],
      existing: [
        { name: '_id_', key: { _id: 1 } },
        { name: 'updatedAt_1', key: { updatedAt: 1 }, expireAfterSeconds: 365 * 24 * 3600 },
      ],
    });
    await ensureTtlIndex(one.collection, { updatedAt: 1 }, THIRTY_DAYS);
    expect(one.dropIndex.mock.calls).toEqual([['updatedAt_1']]);
    expect(one.createIndex.mock.calls).toEqual([
      [{ updatedAt: 1 }, { expireAfterSeconds: THIRTY_DAYS }],
      [{ updatedAt: 1 }, { expireAfterSeconds: THIRTY_DAYS }],
    ]);
  });

  it('une autre instance l’a déjà retiré (code 27) : il est reposé quand même', async () => {
    const one = fakeCollection({ createFailures: [mongoError(85)], dropFailure: mongoError(27) });
    await ensureTtlIndex(one.collection, { updatedAt: 1 }, THIRTY_DAYS);
    expect(one.createIndex).toHaveBeenCalledTimes(2);
  });

  it('toute autre erreur remonte, sans rien retirer : le démarrage échoue au lieu de laisser la collection sans TTL', async () => {
    const one = fakeCollection({ createFailures: [mongoError(13)] });
    await expect(ensureTtlIndex(one.collection, { updatedAt: 1 }, THIRTY_DAYS)).rejects.toThrow('code 13');
    expect(one.dropIndex).not.toHaveBeenCalled();

    const two = fakeCollection({ createFailures: [mongoError(85)], dropFailure: mongoError(13) });
    await expect(ensureTtlIndex(two.collection, { updatedAt: 1 }, THIRTY_DAYS)).rejects.toThrow('code 13');
    expect(two.createIndex).toHaveBeenCalledTimes(1);
  });
});
