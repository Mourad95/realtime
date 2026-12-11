import type { Db } from 'mongodb';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PostOutcome } from './slack/slack-webhook';
import { markerOf, scheduleVolumeWatch, VOLUME_EVERY_MS, VOLUME_TURNS_PER_WEEK, VolumeWatch, volumeMessage, type VolumeAlert, type VolumePost } from './volume-watch';

type Doc = Record<string, unknown> & { _id?: unknown };

const NOW = new Date('2026-11-18T12:00:00Z');
const DAY_MS = 24 * 3600 * 1000;
const SENT: PostOutcome = { kind: 'sent' };

/** Juste ce que lit et écrit la surveillance ; chaque opération rend la main, comme le vrai pilote. */
function memoryDb() {
  const journal: Doc[] = [];
  const meta: Doc[] = [];
  const tick = () => new Promise((resolve) => setImmediate(resolve));
  const collections: Record<string, unknown> = {
    assistant_journal: {
      countDocuments: async (filter: { at: { $gte: Date } }) => (await tick(), journal.filter((doc) => (doc.at as Date) >= filter.at.$gte).length),
    },
    assistant_meta: {
      findOne: async (filter: Doc) => (await tick(), meta.find((doc) => doc._id === filter._id) ?? null),
      insertOne: async (doc: Doc) => {
        await tick();
        if (meta.some((one) => one._id === doc._id)) throw Object.assign(new Error('E11000 duplicate key'), { code: 11000 });
        meta.push(doc);
      },
      deleteOne: async (filter: Doc) => {
        await tick();
        const index = meta.findIndex((doc) => doc._id === filter._id);
        if (index >= 0) meta.splice(index, 1);
      },
    },
  };
  const db = { collection: (name: string) => collections[name] } as unknown as Db;
  const turns = (count: number, ageMs: number) => {
    for (let i = 0; i < count; i += 1) journal.push({ at: new Date(NOW.getTime() - ageMs) });
  };
  return { db, meta, turns };
}

const postOf = (outcome: PostOutcome = SENT) => vi.fn<(text: string) => Promise<PostOutcome>>(async () => outcome);

describe('VolumeWatch', () => {
  it('sous le seuil, rien ne part ; les tours de plus de 7 jours ne comptent pas', async () => {
    const memory = memoryDb();
    memory.turns(4, DAY_MS);
    memory.turns(10, 8 * DAY_MS);
    const post = postOf();
    expect(await new VolumeWatch(memory.db, post, 5).run(NOW)).toBeNull();
    expect(post).not.toHaveBeenCalled();
    expect(memory.meta).toEqual([]);
  });

  it('au seuil, un message unique : le marqueur reste et les passages suivants se taisent', async () => {
    const memory = memoryDb();
    memory.turns(5, DAY_MS);
    const post = postOf();
    const watch = new VolumeWatch(memory.db, post, 5);
    expect(await watch.run(NOW)).toEqual({ turns: 5, outcome: SENT, marker: 'volume-alert-5' });
    expect(post).toHaveBeenCalledWith(volumeMessage(5, 5));
    expect(memory.meta).toEqual([{ _id: 'volume-alert-5', at: NOW, turns: 5 }]);
    memory.turns(20, 0);
    expect(await watch.run(NOW)).toBeNull();
    expect(post).toHaveBeenCalledTimes(1);
  });

  it('deux instances au même moment : une seule poste', async () => {
    const memory = memoryDb();
    memory.turns(5, DAY_MS);
    const post = postOf();
    const results = await Promise.all([new VolumeWatch(memory.db, post, 5).run(NOW), new VolumeWatch(memory.db, post, 5).run(NOW)]);
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(post).toHaveBeenCalledTimes(1);
  });

  it('rien n’est parti : le marqueur se retire et le passage suivant réessaie', async () => {
    const memory = memoryDb();
    memory.turns(5, DAY_MS);
    const notSent: PostOutcome = { kind: 'not_sent', detail: 'HTTP 404 no_service' };
    const post = postOf(notSent);
    const watch = new VolumeWatch(memory.db, post, 5);
    expect(await watch.run(NOW)).toEqual({ turns: 5, outcome: notSent, marker: 'volume-alert-5' });
    expect(memory.meta).toEqual([]);
    post.mockResolvedValueOnce(SENT);
    expect(await watch.run(NOW)).toEqual({ turns: 5, outcome: SENT, marker: 'volume-alert-5' });
    expect(memory.meta).toHaveLength(1);
  });

  it('un envoi peut-être parti ou refusé tel quel garde le marqueur : jamais de doublon', async () => {
    for (const outcome of [{ kind: 'unknown', detail: 'timeout' }, { kind: 'rejected', detail: 'HTTP 400 invalid_payload' }] as PostOutcome[]) {
      const memory = memoryDb();
      memory.turns(5, DAY_MS);
      expect(await new VolumeWatch(memory.db, postOf(outcome), 5).run(NOW)).toEqual({ turns: 5, outcome, marker: 'volume-alert-5' });
      expect(memory.meta).toHaveLength(1);
    }
  });

  it('un envoi qui lève, rejet ou levée synchrone, garde le marqueur et remonte la panne avec sa cause', async () => {
    const boom = new Error('boom');
    const posts: VolumePost[] = [async () => Promise.reject(boom), () => { throw boom; }];
    for (const post of posts) {
      const memory = memoryDb();
      memory.turns(5, DAY_MS);
      const error = await new VolumeWatch(memory.db, post, 5).run(NOW).then(
        () => undefined,
        (caught: unknown) => caught as Error,
      );
      expect(error).toBeInstanceOf(Error);
      expect(error?.message).toBe("envoi peut-être parti, marqueur gardé, supprimer `volume-alert-5` de `assistant_meta` pour réarmer s'il n'est pas arrivé : boom");
      expect(error?.cause).toBe(boom);
      expect(memory.meta).toHaveLength(1);
    }
  });

  it('rien n’est parti et le marqueur ne se retire pas : la panne nomme le document à supprimer pour réarmer', async () => {
    const memory = memoryDb();
    memory.turns(5, DAY_MS);
    const meta = memory.db.collection('assistant_meta') as unknown as Record<string, unknown>;
    const db = {
      collection: (name: string) =>
        name === 'assistant_meta'
          ? { findOne: meta.findOne, insertOne: meta.insertOne, deleteOne: async () => Promise.reject(new Error('mongo')) }
          : memory.db.collection(name),
    } as unknown as Db;
    const run = new VolumeWatch(db, postOf({ kind: 'not_sent', detail: 'HTTP 404 no_service' }), 5).run(NOW);
    await expect(run).rejects.toThrow('envoi non parti (HTTP 404 no_service) et marqueur non retiré, supprimer `volume-alert-5` de `assistant_meta` pour réarmer : mongo');
    expect(memory.meta).toHaveLength(1);
  });

  it('une écriture du marqueur en panne remonte sans rien poster', async () => {
    const memory = memoryDb();
    memory.turns(5, DAY_MS);
    const db = {
      collection: (name: string) =>
        name === 'assistant_meta' ? { findOne: async () => null, insertOne: async () => Promise.reject(new Error('mongo')) } : memory.db.collection(name),
    } as unknown as Db;
    const post = postOf();
    await expect(new VolumeWatch(db, post, 5).run(NOW)).rejects.toThrow('mongo');
    expect(post).not.toHaveBeenCalled();
  });

  it('seuil par défaut : 7 700 tours, cité dans le message avec le document à supprimer pour réarmer', async () => {
    expect(VOLUME_TURNS_PER_WEEK).toBe(7_700);
    const text = volumeMessage(7_812, VOLUME_TURNS_PER_WEEK);
    expect(text).toContain('7812 tours sur les 7 derniers jours');
    expect(text).toContain('seuil de 7700');
    expect(text).toContain('`volume-alert-7700` de `assistant_meta`');
    expect(markerOf(VOLUME_TURNS_PER_WEEK)).toBe('volume-alert-7700');
    const memory = memoryDb();
    memory.turns(7_699, DAY_MS);
    expect(await new VolumeWatch(memory.db, postOf()).run(NOW)).toBeNull();
  });
});

describe('scheduleVolumeWatch', () => {
  afterEach(() => vi.useRealTimers());

  it('surveille au démarrage puis toutes les six heures ; trace l’envoi, l’échec et la panne sans arrêter la suite', async () => {
    vi.useFakeTimers({ now: NOW });
    const marker = 'volume-alert-7700';
    const run = vi.fn<(now: Date) => Promise<VolumeAlert | null>>(async () => ({ turns: 7_800, outcome: SENT, marker }));
    const logger = { log: vi.fn<(text: string) => void>(), error: vi.fn<(text: string) => void>() };
    const stop = scheduleVolumeWatch({ run }, logger);
    await vi.advanceTimersByTimeAsync(0);
    expect(run).toHaveBeenCalledWith(NOW);
    expect(logger.log).toHaveBeenCalledWith('alerte de volume postée : 7800 tours sur 7 jours');
    run.mockResolvedValueOnce({ turns: 7_800, outcome: { kind: 'not_sent', detail: 'HTTP 404 no_service' }, marker });
    await vi.advanceTimersByTimeAsync(VOLUME_EVERY_MS);
    expect(logger.error).toHaveBeenCalledWith('alerte de volume non postée, réessai au passage suivant : not_sent HTTP 404 no_service');
    run.mockResolvedValueOnce({ turns: 7_800, outcome: { kind: 'unknown', detail: 'HTTP 502' }, marker });
    await vi.advanceTimersByTimeAsync(VOLUME_EVERY_MS);
    expect(logger.error).toHaveBeenCalledWith(
      "alerte de volume peut-être non postée, marqueur gardé, supprimer `volume-alert-7700` de `assistant_meta` pour réarmer si elle n'est pas arrivée : unknown HTTP 502",
    );
    run.mockRejectedValueOnce(new Error('mongo'));
    await vi.advanceTimersByTimeAsync(VOLUME_EVERY_MS);
    expect(logger.error).toHaveBeenCalledWith('surveillance du volume : mongo');
    run.mockResolvedValueOnce(null);
    await vi.advanceTimersByTimeAsync(VOLUME_EVERY_MS);
    expect(run).toHaveBeenCalledTimes(5);
    expect(logger.log).toHaveBeenCalledTimes(1);
    expect(logger.error).toHaveBeenCalledTimes(3);
    await stop();
    await vi.advanceTimersByTimeAsync(VOLUME_EVERY_MS);
    expect(run).toHaveBeenCalledTimes(5);
  });
});
