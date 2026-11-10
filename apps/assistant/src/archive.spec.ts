import type { Db } from 'mongodb';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ARCHIVE_EVERY_MS, JournalArchive, readDay, scheduleArchive } from './archive';
import type { JournalEntry } from './journal';

type Doc = Record<string, unknown> & { _id?: unknown };
type Filter = Record<string, unknown>;

const isOperator = (cond: unknown): cond is Record<string, unknown> => typeof cond === 'object' && cond !== null && !(cond instanceof Date) && Object.keys(cond).every((key) => key.startsWith('$'));

function matches(doc: Doc, filter: Filter) {
  return Object.entries(filter).every(([key, cond]) => {
    const value = doc[key] as Date & string;
    if (!isOperator(cond)) return value === cond;
    if ('$in' in cond) return (cond.$in as unknown[]).includes(value);
    return value >= (cond.$gte as Date) && value < (cond.$lt as Date);
  });
}

/** Une base en mémoire, juste ce que lit et écrit l'archive : chaque opération rend la main, comme le vrai pilote. */
function memoryDb() {
  const data = new Map<string, Doc[]>();
  const rows = (name: string) => data.get(name) ?? data.set(name, []).get(name)!;
  const tick = () => new Promise((resolve) => setImmediate(resolve));
  const createIndex = vi.fn<(keys: unknown, options?: unknown) => Promise<string>>(async () => 'ok');
  const collection = (name: string) => ({
    createIndex,
    find: (filter: Filter) => {
      let found = rows(name).filter((doc) => matches(doc, filter));
      const cursor = {
        sort: (spec: Record<string, number>) => {
          const [key] = Object.keys(spec) as [string];
          found = [...found].sort((one, other) => Number(one[key] as number) - Number(other[key] as number));
          return cursor;
        },
        toArray: async () => (await tick(), found.map((doc) => ({ ...doc }))),
      };
      return cursor;
    },
    findOne: async (filter: Filter) => (await tick(), rows(name).find((doc) => matches(doc, filter)) ?? null),
    insertOne: async (doc: Doc) => {
      await tick();
      if (rows(name).some((one) => one._id === doc._id)) throw Object.assign(new Error('E11000 duplicate key'), { code: 11000 });
      rows(name).push(doc);
    },
    findOneAndUpdate: async (filter: Filter, update: { $setOnInsert: Doc }) => {
      await tick();
      const found = rows(name).find((doc) => matches(doc, filter));
      if (found) return found;
      const created = { ...filter, ...update.$setOnInsert };
      rows(name).push(created);
      return created;
    },
    replaceOne: async (filter: Filter, doc: Doc) => {
      await tick();
      const index = rows(name).findIndex((one) => matches(one, filter));
      if (index < 0) rows(name).push({ ...filter, ...structuredClone(doc) });
      else rows(name)[index] = { _id: rows(name)[index]!._id, ...structuredClone(doc) };
    },
    deleteMany: async (filter: Filter) => {
      await tick();
      data.set(name, rows(name).filter((doc) => !matches(doc, filter)));
    },
  });
  return { db: { collection } as unknown as Db, rows, createIndex };
}

const NOW = new Date('2026-11-07T10:00:00Z');
const at = (iso: string) => new Date(iso);

const entry = (over: Partial<JournalEntry>): JournalEntry => ({
  at: at('2026-11-05T09:00:00Z'),
  userId: 'u1',
  requestId: 'r1',
  history: 0,
  plan: 'free',
  catalogVersion: '8b3343ec',
  model: 'claude-haiku-5-5',
  shape: { measures: 32, parts: ['piano'], selection: null, notesSent: 0 },
  usage: { input: 600, cacheRead: 2300, cacheWrite: 0, output: 150 },
  costUsd: 0.0002,
  latencyMs: 900,
  result: 'commands',
  commands: ['set_tempo'],
  answer: '[{"command":"set_tempo","params":{"bpm":90}}]',
  request: 'tempo 90',
  ...over,
});

const put = (rows: Doc[], ...entries: JournalEntry[]) => rows.push(...entries.map((one) => ({ ...one }) as unknown as Doc));

function seeded(partBytes?: number) {
  const memory = memoryDb();
  put(
    memory.rows('assistant_journal'),
    entry({ conversationId: 'c1', lang: 'fr', app: 'pianoconvert', appliedAt: at('2026-11-05T09:00:05Z') }),
    entry({ at: at('2026-11-05T21:00:00Z'), userId: 'u2', plan: 'solo', commands: ['transpose', 'set_tempo'], appliedAt: at('2026-11-05T21:00:02Z'), undoneAt: at('2026-11-05T21:01:00Z'), vote: 'down', votedAt: at('2026-11-05T21:01:05Z') }),
    entry({ at: at('2026-11-05T22:00:00Z'), result: 'provider_error', code: 'HTTP 529', usage: null, costUsd: 0, commands: undefined, answer: undefined, retry: 'invalid_params', request: 'écris à jean.dupont@mail.fr ou au 06 12 34 56 78' }),
    entry({ at: at('2026-10-31T12:00:00Z'), result: 'blocked', code: 'quota_exceeded', usage: null, costUsd: 0, latencyMs: 0, commands: undefined, answer: undefined, hour: '2026-10-31T12', repeats: 3 }),
    // La veille n'est pas close pour les marques du front ; le 8 octobre sort déjà du journal chaud.
    entry({ at: at('2026-11-06T08:00:00Z') }),
    entry({ at: at('2026-10-08T08:00:00Z') }),
  );
  return { ...memory, archive: new JournalArchive(memory.db, partBytes) };
}

describe('JournalArchive', () => {
  it('index : chaque jour archivé expire seul, à sa date ; ses parties se relisent par jour', async () => {
    const { archive, createIndex } = seeded();
    await archive.ensureIndexes();
    expect(createIndex.mock.calls).toEqual([[{ expiresAt: 1 }, { expireAfterSeconds: 0 }], [{ day: 1, batch: 1, part: 1 }]]);
  });

  it('archive une fois chaque jour clos encore au journal chaud, du 29e jour à l’avant-veille ; un jour vide reste un document', async () => {
    const { archive, rows } = seeded();
    const days = await archive.run(NOW);
    expect(days).toHaveLength(28);
    expect(days[0]).toBe('2026-10-09');
    expect(days.at(-1)).toBe('2026-11-05');
    expect(await archive.run(NOW)).toEqual([]);
    const byDay = new Map(rows('assistant_archive').map((doc) => [doc._id, doc]));
    expect(byDay.get('2026-11-05')).toMatchObject({ day: '2026-11-05', part: 0, parts: 1, count: 3, users: 2, expiresAt: at('2027-11-05T00:00:00Z') });
    expect(byDay.get('2026-10-12')).toMatchObject({ count: 0, users: 0, parts: 1 });
    expect(await archive.read('2026-10-12')).toEqual([]);
    expect(await archive.read('2026-11-20')).toEqual([]);
    expect(await archive.run(at('2026-11-08T10:00:00Z'))).toEqual(['2026-11-06']);
  });

  it('une ligne JSON par tour, compressée : l’utilisateur pseudonymisé, stable d’un jour et d’une instance à l’autre', async () => {
    const { archive, rows, db } = seeded();
    await archive.run(NOW);
    const day = (id: string) => readDay(rows('assistant_archive').find((doc) => doc._id === id)!.gz as Parameters<typeof readDay>[0]);
    const lines = day('2026-11-05');
    expect(await archive.read('2026-11-05')).toEqual(lines);
    expect(lines.map((line) => line.at)).toEqual(['2026-11-05T09:00:00.000Z', '2026-11-05T21:00:00.000Z', '2026-11-05T22:00:00.000Z']);
    expect(lines[0]).toMatchObject({ request: 'tempo 90', conversationId: 'c1', appliedAt: '2026-11-05T09:00:05.000Z', shape: { measures: 32 } });
    for (const line of lines) {
      expect(line).not.toHaveProperty('userId');
      expect(line).not.toHaveProperty('_id');
      expect(line.user).toMatch(/^[0-9a-f]{16}$/);
    }
    expect(lines[0]!.user).toBe(lines[2]!.user);
    expect(lines[0]!.user).not.toBe(lines[1]!.user);
    expect(day('2026-10-31')[0]!.user).toBe(lines[0]!.user);
    const other = new JournalArchive(db);
    put(rows('assistant_journal'), entry({ at: at('2026-11-06T09:00:00Z') }));
    await other.run(at('2026-11-08T10:00:00Z'));
    expect(day('2026-11-06')[0]!.user).toBe(lines[0]!.user);
    expect(rows('assistant_meta')).toHaveLength(1);
  });

  it('statistiques d’un jour actif, gardées sans limite : volumes, coûts, verdicts, commandes, usages, clés assainies', async () => {
    const { archive, rows } = seeded();
    await archive.run(NOW);
    const day = (id: string) => rows('assistant_stats').find((doc) => doc._id === id);
    expect(day('2026-11-05')).toEqual({
      _id: '2026-11-05',
      turns: 3,
      modelTurns: 3,
      userDays: 2,
      conversations: 1,
      retries: 1,
      costUsd: 0.0004,
      latencyMs: 2700,
      tokens: { input: 1200, cacheRead: 4600, cacheWrite: 0, output: 300 },
      result: { commands: 2, provider_error: 1 },
      code: { HTTP_529: 1 },
      command: { set_tempo: 2, transpose: 1 },
      applied: 2,
      undone: 1,
      vote: { down: 1 },
      lang: { fr: 1 },
      app: { pianoconvert: 1 },
      plan: { free: 2, solo: 1 },
    });
    // Un document « blocked » regroupe les essais refusés d'une heure : chacun compte, aucun n'a de latence.
    expect(day('2026-10-31')).toMatchObject({ vote: {}, turns: 3, modelTurns: 0, latencyMs: 0, costUsd: 0, result: { blocked: 3 }, code: { quota_exceeded: 3 }, plan: { free: 3 }, command: {} });
    expect(rows('assistant_stats')).toHaveLength(2);
  });

  it('statistiques d’un mois : la somme de ses jours, et le nombre de jours actifs', async () => {
    const { archive } = seeded();
    await archive.run(NOW);
    await archive.run(at('2026-11-08T10:00:00Z'));
    const november = await archive.month('2026-11');
    expect(november).toMatchObject({ month: '2026-11', days: 2, turns: 4, modelTurns: 4, userDays: 3, latencyMs: 3600, result: { commands: 3, provider_error: 1 }, command: { set_tempo: 3, transpose: 1 }, plan: { free: 3, solo: 1 } });
    expect(november.costUsd).toBeCloseTo(0.0006, 10);
    expect(await archive.month('2026-10')).toMatchObject({ days: 1, turns: 3, result: { blocked: 3 } });
    expect(await archive.month('2026-09')).toEqual({ month: '2026-09', days: 0 });
  });

  it('le texte libre de l’archive est masqué (e-mails, numéros, liens) ; le journal chaud reste brut', async () => {
    const { archive, rows } = seeded();
    await archive.run(NOW);
    const [, , late] = await archive.read('2026-11-05');
    expect(late!.request).toBe('écris à [email] ou au [tel]');
    expect(rows('assistant_journal').some((doc) => doc.request === 'écris à jean.dupont@mail.fr ou au 06 12 34 56 78')).toBe(true);
  });

  it('un jour trop gros se découpe en parties relues dans l’ordre ; deux instances n’en laissent qu’un jeu', async () => {
    const { db, rows } = seeded(200);
    const [one, other] = [new JournalArchive(db, 200), new JournalArchive(db, 200)];
    await Promise.all([one.run(NOW), other.run(NOW)]);
    const parts = rows('assistant_archive').filter((doc) => doc.day === '2026-11-05');
    expect(parts).toHaveLength(3);
    expect(parts.find((doc) => doc._id === '2026-11-05')).toMatchObject({ part: 0, parts: 3, count: 3 });
    for (const part of parts) expect(readDay(part.gz as Parameters<typeof readDay>[0])).toHaveLength(1);
    const lines = await one.read('2026-11-05');
    expect(lines.map((line) => line.at)).toEqual(['2026-11-05T09:00:00.000Z', '2026-11-05T21:00:00.000Z', '2026-11-05T22:00:00.000Z']);
    expect(rows('assistant_stats').find((doc) => doc._id === '2026-11-05')).toMatchObject({ turns: 3 });
  });

  it('une partie refusée en cours de jour : le lot entamé s’efface, rien d’orphelin ne reste un an', async () => {
    const { db, rows } = seeded(200);
    const flaky = {
      collection: (name: string) => {
        const real = db.collection(name) as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
        if (name !== 'assistant_archive') return real;
        return { ...real, insertOne: (doc: Doc) => (doc.day === '2026-11-05' && doc.part === 2 ? Promise.reject(new Error('mongo')) : real.insertOne!(doc)) };
      },
    } as unknown as Db;
    await expect(new JournalArchive(flaky, 200).run(NOW)).rejects.toThrow('mongo');
    expect(rows('assistant_archive').filter((doc) => doc.day === '2026-11-05')).toEqual([]);
  });

  it('deux instances au même moment : chaque jour archivé et compté une seule fois', async () => {
    const { db, rows } = seeded();
    const [one, other] = await Promise.all([new JournalArchive(db).run(NOW), new JournalArchive(db).run(NOW)]);
    expect([...one, ...other].sort()).toHaveLength(28);
    expect(rows('assistant_archive')).toHaveLength(28);
    expect(rows('assistant_stats').find((doc) => doc._id === '2026-11-05')).toMatchObject({ turns: 3 });
    expect(rows('assistant_meta')).toHaveLength(1);
  });

  it('une panne remonte au passage : le sel se relit au suivant, une écriture refusée n’est pas prise pour un doublon ni comptée deux fois', async () => {
    const { db, rows } = seeded();
    const down = { meta: true, archive: true };
    const failing = (name: string, method: string, when: () => boolean) => {
      const real = db.collection(name) as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
      return { ...real, [method]: (...args: unknown[]) => (when() ? Promise.reject(new Error('mongo')) : real[method]!(...args)) };
    };
    const flaky = {
      collection: (name: string) => {
        if (name === 'assistant_meta') return failing(name, 'findOneAndUpdate', () => down.meta);
        if (name === 'assistant_archive') return failing(name, 'insertOne', () => down.archive);
        return db.collection(name);
      },
    } as unknown as Db;
    const archive = new JournalArchive(flaky);
    await expect(archive.run(NOW)).rejects.toThrow('mongo');
    down.meta = false;
    await expect(archive.run(NOW)).rejects.toThrow('mongo');
    down.archive = false;
    expect(await archive.run(NOW)).toHaveLength(28);
    // Les chiffres posés avant l'écriture ratée sont réécrits, jamais ajoutés une seconde fois.
    expect(rows('assistant_stats').find((doc) => doc._id === '2026-11-05')).toMatchObject({ turns: 3, modelTurns: 3 });
    expect(rows('assistant_stats')).toHaveLength(2);
  });
});

describe('scheduleArchive', () => {
  afterEach(() => vi.useRealTimers());

  it('archive au démarrage puis toutes les six heures ; une panne se trace sans arrêter la suite', async () => {
    vi.useFakeTimers({ now: NOW });
    const run = vi.fn<(now: Date) => Promise<string[]>>(async () => ['2026-11-05']);
    const logger = { log: vi.fn<(text: string) => void>(), error: vi.fn<(text: string) => void>() };
    const stop = scheduleArchive({ run }, logger);
    await vi.advanceTimersByTimeAsync(0);
    expect(run).toHaveBeenCalledWith(NOW);
    expect(logger.log).toHaveBeenCalledWith('journal archivé : 2026-11-05');
    run.mockRejectedValueOnce(new Error('mongo'));
    await vi.advanceTimersByTimeAsync(ARCHIVE_EVERY_MS);
    expect(logger.error).toHaveBeenCalledWith('archive du journal : mongo');
    run.mockResolvedValueOnce([]);
    await vi.advanceTimersByTimeAsync(ARCHIVE_EVERY_MS);
    expect(run).toHaveBeenCalledTimes(3);
    expect(logger.log).toHaveBeenCalledTimes(1);
    await stop();
    await vi.advanceTimersByTimeAsync(ARCHIVE_EVERY_MS);
    expect(run).toHaveBeenCalledTimes(3);
  });

  it('l’arrêt attend le passage en cours : le client Mongo ne se ferme pas sous une archive', async () => {
    let finish!: (days: string[]) => void;
    const run = vi.fn<(now: Date) => Promise<string[]>>(() => new Promise((resolve) => (finish = resolve)));
    const logger = { log: vi.fn<(text: string) => void>(), error: vi.fn<(text: string) => void>() };
    const stop = scheduleArchive({ run }, logger);
    let stopped = false;
    const stopping = stop().then(() => (stopped = true));
    await new Promise((resolve) => setImmediate(resolve));
    expect(stopped).toBe(false);
    finish(['2026-11-05']);
    await stopping;
    expect(logger.log).toHaveBeenCalledWith('journal archivé : 2026-11-05');
    await stop();
  });
});
