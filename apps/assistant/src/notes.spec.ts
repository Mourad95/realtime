import type { Db } from 'mongodb';
import { describe, expect, it, vi } from 'vitest';
import { CONVERSATION_TTL_S } from './conversations';
import { AssistantNotes, digestOf, isRouteApp, NOTES_TTL_S, type Notes } from './notes';

const NOW = new Date('2026-11-18T10:00:00Z');
const DAY = 24 * 3600 * 1000;
const daysAgo = (n: number) => new Date(NOW.getTime() - n * DAY);

function setup(found: Notes | null = null) {
  const collection = {
    createIndex: vi.fn<() => Promise<string>>(async () => 'ok'),
    findOne: vi.fn<() => Promise<Notes | null>>(async () => found),
    updateOne: vi.fn<() => Promise<{ acknowledged: boolean }>>(async () => ({ acknowledged: true })),
    deleteOne: vi.fn<() => Promise<{ deletedCount: number }>>(async () => ({ deletedCount: 1 })),
  };
  const collectionOf = vi.fn<(name: string) => typeof collection>(() => collection);
  const db = { collection: collectionOf } as unknown as Db;
  return { notes: new AssistantNotes(db), collection, collectionOf };
}

describe('AssistantNotes', () => {
  it('collection assistant_notes, expiration 30 jours après la dernière écriture, comme les conversations', async () => {
    const { notes, collection, collectionOf } = setup();
    await notes.ensureIndexes();
    expect(collectionOf).toHaveBeenCalledWith('assistant_notes');
    expect(collection.createIndex.mock.calls).toEqual([[{ updatedAt: 1 }, { expireAfterSeconds: NOTES_TTL_S }]]);
    expect(NOTES_TTL_S).toBe(CONVERSATION_TTL_S);
  });

  it('lit le carnet du compte sous son id, un carnet échu (TTL pas encore passé) ne se lit plus', async () => {
    const stored: Notes = { need: { app: 'bandconvert' }, updatedAt: daysAgo(2) };
    const { notes, collection } = setup(stored);
    expect(await notes.read('u1', NOW)).toEqual(stored);
    expect(collection.findOne).toHaveBeenCalledWith({ _id: 'u1', updatedAt: { $gt: daysAgo(30) } }, { projection: { _id: 0 } });
  });

  it('écrit le besoin en champs pointés (une valeur tue garde la précédente), la route et l’offre datées', async () => {
    const { notes, collection } = setup();
    await notes.record('u1', { need: { app: 'guitarconvert' }, route: { app: 'guitarconvert', mode: 'arrangement' }, offer: 'galaxy' }, NOW);
    expect(collection.updateOne).toHaveBeenCalledWith(
      { _id: 'u1' },
      {
        $set: {
          'need.app': 'guitarconvert',
          lastRoute: { app: 'guitarconvert', mode: 'arrangement', at: NOW },
          lastOffer: { plan: 'galaxy', at: NOW },
          updatedAt: NOW,
        },
      },
      { upsert: true },
    );
  });

  it('un tour sans rien de neuf repousse l’expiration d’un carnet existant, sans en créer', async () => {
    const { notes, collection } = setup();
    await notes.record('u1', { need: {} }, NOW);
    expect(collection.updateOne).toHaveBeenCalledWith({ _id: 'u1' }, { $set: { updatedAt: NOW } });
  });

  it('la purge retire le document du compte et rend le nombre supprimé', async () => {
    const { notes, collection } = setup();
    expect(await notes.erase('u1')).toBe(1);
    expect(collection.deleteOne).toHaveBeenCalledWith({ _id: 'u1' });
  });
});

describe('digestOf', () => {
  it('sans carnet, ou carnet vide : null, le prompt n’a pas de bloc', () => {
    expect(digestOf(null, NOW)).toBeNull();
    expect(digestOf({ need: {}, updatedAt: NOW }, NOW)).toBeNull();
  });

  it('les dates deviennent un âge en jours entiers, jamais négatif ; un ancien carnet ne livre que l’instrument', () => {
    const notes = {
      need: { app: 'pianoconvert', content: 'band', format: 'pdf' },
      lastRoute: { app: 'pianoconvert', mode: 'transcription', at: daysAgo(3.5) },
      lastOffer: { plan: 'solo', at: new Date(NOW.getTime() + 1000) },
      updatedAt: NOW,
    } as Notes;
    expect(digestOf(notes, NOW)).toEqual({
      need: { app: 'pianoconvert' },
      lastRoute: { app: 'pianoconvert', mode: 'transcription', daysAgo: 3 },
      lastOffer: { plan: 'solo', daysAgo: 0 },
    });
  });

  it('une route seule suffit à donner un bloc ; la difficulté d’un ancien carnet ne passe plus', () => {
    expect(digestOf({ lastRoute: { app: 'drumconvert', mode: 'transcription', difficulty: 'complete', at: daysAgo(1) }, updatedAt: NOW }, NOW)).toEqual({
      need: {},
      lastRoute: { app: 'drumconvert', mode: 'transcription', daysAgo: 1 },
    });
  });
});

describe('isRouteApp', () => {
  it('reconnaît les apps de route, refuse le reste', () => {
    expect(isRouteApp('bandconvert')).toBe(true);
    expect(isRouteApp('hub')).toBe(false);
  });
});
