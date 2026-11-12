import type { Db } from 'mongodb';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { AssistantContextData } from './context/context';
import { withFeed } from './feed';
import { ANSWER_MAX, AssistantJournal, answerOf, JOURNAL_TTL_S, shapeOf, type JournalEntry } from './journal';

const golden = JSON.parse(readFileSync(path.join(__dirname, '../test/fixtures/context/golden.json'), 'utf8')) as { data: AssistantContextData }[];
const at = (iso: string) => new Date(iso);

const entry = (over: Partial<JournalEntry> = {}): JournalEntry => ({
  at: at('2026-11-05T10:00:00Z'),
  userId: 'u',
  requestId: 'r1',
  history: 0,
  plan: 'free',
  catalogVersion: '8b3343ec',
  model: 'm',
  shape: { measures: 4, parts: ['piano'], selection: null, notesSent: 0 },
  usage: null,
  costUsd: 0,
  latencyMs: 3,
  result: 'commands',
  request: 'tempo 90',
  ...over,
});

type Doc = JournalEntry & { _id: number };
type UpdateOne = (
  filter: Record<string, unknown>,
  update: { $setOnInsert?: Partial<JournalEntry>; $inc: { repeats: number } },
  options?: { upsert: boolean },
) => Promise<{ acknowledged: boolean; matchedCount?: number }>;

/** Le journal en mémoire : insertion, index, et la mise à jour du plus récent des documents filtrés. */
function memoryJournal() {
  const docs: Doc[] = [];
  const test = (value: unknown, want: unknown) => {
    if (want === null || typeof want !== 'object') return value === want;
    if ('$ne' in want) return value !== want.$ne;
    if ('$in' in want) return (want.$in as unknown[]).includes(value);
    return '$exists' in want && (value !== undefined) === want.$exists;
  };
  const matches = (doc: Doc, filter: Record<string, unknown>) => Object.entries(filter).every(([key, want]) => test(doc[key as keyof Doc], want));
  const collection = {
    createIndex: vi.fn<(keys: unknown, options?: unknown) => Promise<string>>(async () => 'ok'),
    find: (filter: Record<string, unknown>, options: { projection: Record<string, 1> }) => ({
      toArray: async () => {
        expect(options.projection).toEqual({ requestId: 1 });
        collection.lastFilter = filter;
        return docs.filter((doc) => matches(doc, filter)).map(({ _id, requestId }) => ({ _id, requestId }));
      },
    }),
    insertOne: async (doc: JournalEntry) => {
      docs.push({ ...doc, _id: docs.length });
      return { acknowledged: true };
    },
    lastFilter: undefined as Record<string, unknown> | undefined,
    findOneAndUpdate: async (filter: Record<string, unknown>, update: { $set?: Record<string, unknown>; $unset?: Record<string, unknown> }, options: { sort: { at: -1 } }) => {
      expect(options.sort).toEqual({ at: -1 });
      collection.lastFilter = filter;
      const latest = docs.filter((doc) => matches(doc, filter)).sort((one, other) => other.at.getTime() - one.at.getTime())[0];
      if (latest) Object.assign(latest, update.$set);
      for (const key of Object.keys(update.$unset ?? {})) if (latest) delete latest[key as keyof Doc];
      return latest ?? null;
    },
    updateOne: vi.fn<UpdateOne>(async (filter, update, options) => {
      if (!update.$setOnInsert) {
        const existing = docs.find((doc) => matches(doc, filter));
        if (existing) existing.repeats = (existing.repeats ?? 0) + update.$inc.repeats;
        return { acknowledged: true, matchedCount: existing ? 1 : 0 };
      }
      expect(options).toEqual({ upsert: true });
      for (const key of Object.keys(filter)) expect(update.$setOnInsert).not.toHaveProperty(key);
      const found = docs.find((doc) => matches(doc, filter)) ?? docs[docs.push({ ...(filter as unknown as JournalEntry), ...update.$setOnInsert, _id: docs.length } as Doc) - 1]!;
      found.repeats = (found.repeats ?? 0) + update.$inc.repeats;
      return { acknowledged: true };
    }),
  };
  const db = { collection: (name: string) => (name === 'assistant_journal' ? collection : undefined) } as unknown as Db;
  return { journal: new AssistantJournal(db), docs, collection };
}

describe('AssistantJournal', () => {
  it('index : 30 jours à chaud, les tours d’un utilisateur, et la demande qu’un signal du front vient marquer', async () => {
    const { journal, collection } = memoryJournal();
    await journal.ensureIndexes();
    expect(JOURNAL_TTL_S).toBe(30 * 24 * 3600);
    expect(collection.createIndex.mock.calls).toEqual([
      [{ at: 1 }, { expireAfterSeconds: JOURNAL_TTL_S }],
      [{ userId: 1, at: -1 }],
      [{ userId: 1, requestId: 1, at: -1 }],
      [{ userId: 1, code: 1, hour: 1 }, { unique: true, partialFilterExpression: { hour: { $exists: true } } }],
    ]);
  });

  it('un document par tour', async () => {
    const { journal, docs } = memoryJournal();
    await journal.record(entry());
    expect(docs).toEqual([{ ...entry(), _id: 0 }]);
  });

  it('l’adresse du compte ne s’écrit jamais : elle ne sert qu’au fil Slack', async () => {
    const { journal, docs } = memoryJournal();
    await journal.record(entry({ email: 'ada@example.com' }));
    await journal.recordBlocked(entry({ email: 'ada@example.com', result: 'blocked', code: 'abuse' }));
    expect(docs).toHaveLength(2);
    for (const doc of docs) expect(doc).not.toHaveProperty('email');
  });

  it('chemin entier, fil puis journal : l’adresse part sur Slack et n’est pas écrite', async () => {
    const { journal, docs } = memoryJournal();
    const posted: string[] = [];
    const feed = withFeed(journal, async (message) => posted.push(JSON.stringify(message)), 'PROD');
    await feed.record(entry({ email: 'ada@example.com' }));
    await feed.recordBlocked(entry({ email: 'ada@example.com', result: 'blocked', code: 'abuse' }));
    expect(posted).toHaveLength(2);
    for (const message of posted) expect(message).toContain('`ada@example.com`');
    expect(docs).toHaveLength(2);
    for (const doc of docs) expect(doc).not.toHaveProperty('email');
  });

  it('refusée avant le modèle : un document par compte, raison et heure UTC, la première demande gardée, les suivantes comptées', async () => {
    const { journal, docs } = memoryJournal();
    const blocked = (iso: string, request: string, code = 'quota_hour') => entry({ at: at(iso), result: 'blocked', code, request });
    await journal.recordBlocked(blocked('2026-11-05T10:01:00Z', 'tempo 90'));
    await journal.recordBlocked(blocked('2026-11-05T10:59:00Z', 'tempo 100'));
    await journal.recordBlocked(blocked('2026-11-05T11:00:00Z', 'tempo 110'));
    await journal.recordBlocked(blocked('2026-11-05T10:30:00Z', 'tempo 120', 'abuse'));
    await journal.recordBlocked({ ...blocked('2026-11-05T10:31:00Z', 'tempo 130'), userId: 'autre' });
    expect(docs.map(({ userId, hour, code, request, repeats }) => [userId, hour, code, request, repeats])).toEqual([
      ['u', '2026-11-05T10', 'quota_hour', 'tempo 90', 2],
      ['u', '2026-11-05T11', 'quota_hour', 'tempo 110', 1],
      ['u', '2026-11-05T10', 'abuse', 'tempo 120', 1],
      ['autre', '2026-11-05T10', 'quota_hour', 'tempo 130', 1],
    ]);
  });

  it('refus simultanés : l’upsert perdant (doublon sur l’index unique) compte quand même sa demande', async () => {
    const { journal, docs, collection } = memoryJournal();
    const blocked = entry({ result: 'blocked', code: 'abuse' });
    await journal.recordBlocked(blocked);
    collection.updateOne.mockRejectedValueOnce(Object.assign(new Error('E11000 duplicate key'), { code: 11000 }));
    await journal.recordBlocked(blocked);
    expect(docs).toHaveLength(1);
    expect(docs[0]).toMatchObject({ userId: 'u', code: 'abuse', hour: '2026-11-05T10', repeats: 2 });
    collection.updateOne.mockRejectedValueOnce(new Error('mongo'));
    await expect(journal.recordBlocked(blocked)).rejects.toThrow('mongo');
  });

  it('appliquée puis annulée : le dernier essai qui a rendu des commandes est marqué, pas un autre tour ni un autre utilisateur', async () => {
    const { journal, docs } = memoryJournal();
    await journal.record(entry({ result: 'invalid', at: at('2026-11-05T10:00:00Z') }));
    await journal.record(entry({ at: at('2026-11-05T10:00:01Z') }));
    await journal.record(entry({ retry: 'invalid_params', at: at('2026-11-05T10:00:02Z') }));
    await journal.record(entry({ userId: 'autre' }));
    await journal.record(entry({ requestId: 'r2' }));
    await journal.mark('u', 'r1', 'appliedAt', at('2026-11-05T10:00:03Z'));
    await journal.mark('u', 'r1', 'undoneAt', at('2026-11-05T10:01:00Z'));
    expect(docs.map(({ appliedAt, undoneAt }) => [appliedAt?.toISOString(), undoneAt?.toISOString()])).toEqual([
      [undefined, undefined],
      [undefined, undefined],
      ['2026-11-05T10:00:03.000Z', '2026-11-05T10:01:00.000Z'],
      [undefined, undefined],
      [undefined, undefined],
    ]);
  });

  it('annulations déjà signalées : seulement les demandes de ce compte dont un essai à commandes porte undoneAt, sans doublon', async () => {
    const { journal, collection } = memoryJournal();
    await journal.record(entry({ requestId: 'r1', undoneAt: at('2026-11-05T10:01:00Z') }));
    await journal.record(entry({ requestId: 'r1', at: at('2026-11-05T10:00:05Z'), undoneAt: at('2026-11-05T10:01:05Z') }));
    await journal.record(entry({ requestId: 'r2' }));
    await journal.record(entry({ requestId: 'r3', result: 'invalid', undoneAt: at('2026-11-05T10:01:00Z') }));
    await journal.record(entry({ requestId: 'r4', userId: 'autre', undoneAt: at('2026-11-05T10:01:00Z') }));
    expect(await journal.undoneAmong('u', ['r1', 'r2', 'r3', 'r4'])).toEqual(['r1']);
    expect(collection.lastFilter).toEqual({ userId: 'u', requestId: { $in: ['r1', 'r2', 'r3', 'r4'] }, result: 'commands', undoneAt: { $exists: true } });
    collection.lastFilter = undefined;
    expect(await journal.undoneAmong('u', [])).toEqual([]);
    expect(collection.lastFilter).toBeUndefined();
  });
});

describe('forme du tour', () => {
  it('avis : posé avec son heure sur le dernier essai qui a appelé le modèle, changé, retiré (l’heure du retrait reste) ; ni un refus avant le modèle ni un autre utilisateur', async () => {
    const { journal, docs, collection } = memoryJournal();
    await journal.record(entry({ result: 'invalid' }));
    await journal.record(entry({ at: at('2026-11-05T10:00:02Z'), result: 'clarify' }));
    await journal.record(entry({ at: at('2026-11-05T10:00:04Z'), result: 'blocked', code: 'quota_hour' }));
    await journal.record(entry({ userId: 'v', at: at('2026-11-05T10:00:05Z') }));
    expect(await journal.vote('u', 'r1', 'up', at('2026-11-05T10:01:00Z'))).toBe(true);
    expect(docs.map(({ vote, votedAt }) => [vote, votedAt])).toEqual([[undefined, undefined], ['up', at('2026-11-05T10:01:00Z')], [undefined, undefined], [undefined, undefined]]);
    await journal.vote('u', 'r1', 'down', at('2026-11-05T10:02:00Z'));
    expect(docs[1]).toMatchObject({ vote: 'down', votedAt: at('2026-11-05T10:02:00Z') });
    await journal.vote('u', 'r1', null, at('2026-11-05T10:03:00Z'));
    expect(docs[1]).not.toHaveProperty('vote');
    expect(docs[1]).toHaveProperty('votedAt', at('2026-11-05T10:03:00Z'));
    expect(await journal.vote('u', 'inconnue', 'up', at('2026-11-05T10:04:00Z'))).toBe(false);
    expect(collection.lastFilter).toEqual({ userId: 'u', requestId: 'inconnue', result: { $ne: 'blocked' } });
  });

  it('la forme de la partition, jamais son contenu : mesures, types des parties, sélection, notes jointes', () => {
    const context = golden[0]!.data;
    const shape = shapeOf(context);
    expect(shape).toEqual({ measures: 65, parts: ['gtrA'], selection: { notes: 3, measures: 1 }, notesSent: 0 });
    const selected = shapeOf({ ...context, selection: { notes: 12, fromMeasure: 3, toMeasure: 6, parts: [1] }, notes: [{ measure: 3, part: 1, staff: 1, text: 'C4 q' }] });
    expect(selected).toMatchObject({ selection: { notes: 12, measures: 4 }, notesSent: 1 });
    expect(shapeOf({ ...context, selection: null }).selection).toBeNull();
    expect(JSON.stringify(shape)).not.toContain(context.title);
  });

  it('la réponse rendue, compacte et bornée', () => {
    const commands = [{ command: 'set_tempo', params: { bpm: 90 } }];
    expect(answerOf(commands)).toBe('[{"command":"set_tempo","params":{"bpm":90}}]');
    expect(answerOf([{ command: 'write_notes', params: { text: 'x'.repeat(5000) } }])).toHaveLength(ANSWER_MAX);
  });
});
