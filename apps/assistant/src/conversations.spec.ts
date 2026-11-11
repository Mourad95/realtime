import type { Db } from 'mongodb';
import { describe, expect, it } from 'vitest';
import { conversationCollection } from '../test/conversation-collection';
import { ACCOUNT_LIVE_MAX, AssistantConversations, CONVERSATION_TTL_S, LIVE_MAX, MESSAGES_MAX, type StoredMessage, TITLE_MAX, TOMBSTONE_TTL_S } from './conversations';

function setup() {
  const collection = conversationCollection();
  const db = { collection: () => collection } as unknown as Db;
  const messagesOf = (id: string) => collection.docs.get(id)!.messages as StoredMessage[];
  return { conversations: new AssistantConversations(db), collection, messagesOf };
}

const NOW = new Date('2026-11-11T10:00:00Z');
const later = (minutes: number) => new Date(NOW.getTime() + minutes * 60_000);
const ID = '0b9a6f3e-1c2d-4e5f-8a7b-6c5d4e3f2a1b';
const REQUEST_ID = '7d3e2f1a-0b9c-4d8e-9f7a-6b5c4d3e2f1a';

const user = (text: string, extra: Partial<StoredMessage> = {}): StoredMessage => ({ id: `u-${text}`, role: 'user', text, at: NOW, surface: 'score', ...extra });
const chopy = (text: string, extra: Partial<StoredMessage> = {}): StoredMessage => ({ id: `c-${text}`, role: 'chopy', text, at: NOW, surface: 'score', ...extra });
const exchange = (id: string, messages: StoredMessage[], scoreId = 's1') => ({ id, scoreId, messages });

describe('AssistantConversations', () => {
  it('index : liste par transcription, 12 mois après le dernier message, pierres tombales 30 jours, plafond et purge du compte', async () => {
    const { conversations, collection } = setup();
    await conversations.ensureIndexes();
    expect(collection.createIndex.mock.calls).toEqual([
      [{ userId: 1, scoreId: 1, updatedAt: -1 }],
      [{ updatedAt: 1 }, { expireAfterSeconds: CONVERSATION_TTL_S }],
      [{ deletedAt: 1 }, { expireAfterSeconds: TOMBSTONE_TTL_S }],
      [{ userId: 1, updatedAt: -1, _id: 1 }, { partialFilterExpression: { live: true } }],
    ]);
    expect(CONVERSATION_TTL_S).toBe(365 * 24 * 3600);
    expect(TOMBSTONE_TTL_S).toBe(30 * 24 * 3600);
  });

  it('le premier échange crée la conversation : titre de la première demande, une demande, dates posées', async () => {
    const { conversations, collection } = setup();
    expect(await conversations.append('u1', exchange(ID, [user('tempo 90'), chopy('Fait.')]), NOW)).toEqual({ kind: 'appended', requests: 1, updatedAt: NOW });
    expect(collection.docs.get(ID)).toMatchObject({ userId: 'u1', scoreId: 's1', live: true, title: 'tempo 90', requests: 1, createdAt: NOW, updatedAt: NOW });
    expect(await conversations.read('u1', ID)).toMatchObject({ scoreId: 's1', title: 'tempo 90', messages: [user('tempo 90'), chopy('Fait.')] });
  });

  it('les échanges suivants s’ajoutent à la fin, sans changer le titre ni la date de création', async () => {
    const { conversations, collection, messagesOf } = setup();
    await conversations.append('u1', exchange(ID, [user('tempo 90')]), NOW);
    expect(await conversations.append('u1', exchange(ID, [user('transpose'), chopy('Transposé.')]), later(5))).toEqual({ kind: 'appended', requests: 2, updatedAt: later(5) });
    expect(collection.docs.get(ID)).toMatchObject({ title: 'tempo 90', createdAt: NOW, updatedAt: later(5) });
    expect(messagesOf(ID).map(({ text }) => text)).toEqual(['tempo 90', 'transpose', 'Transposé.']);
  });

  it('un échange renvoyé (réponse perdue, nouvel essai du front) ne se range pas deux fois ni ne recompte ses demandes', async () => {
    const { conversations, collection, messagesOf } = setup();
    await conversations.append('u1', exchange(ID, [user('tempo 90'), chopy('Fait.')]), NOW);
    expect(await conversations.append('u1', exchange(ID, [user('tempo 90'), chopy('Fait.')]), later(1))).toEqual({ kind: 'appended', requests: 1, updatedAt: NOW });
    expect(messagesOf(ID).map(({ id }) => id)).toEqual(['u-tempo 90', 'c-Fait.']);
    expect(collection.docs.get(ID)).toMatchObject({ requests: 1, updatedAt: NOW });
  });

  it('un renvoi qui recoupe en partie l’historique : seuls les messages absents s’ajoutent', async () => {
    const { conversations, collection, messagesOf } = setup();
    await conversations.append('u1', exchange(ID, [user('tempo 90')]), NOW);
    expect(await conversations.append('u1', exchange(ID, [user('tempo 90'), chopy('Fait.'), user('transpose')]), later(1))).toEqual({ kind: 'appended', requests: 2, updatedAt: later(1) });
    expect(messagesOf(ID).map(({ text }) => text)).toEqual(['tempo 90', 'Fait.', 'transpose']);
    expect(collection.docs.get(ID)?.requests).toBe(2);
  });

  it('deux premiers ajouts croisés du même compte : le perdant bute sur la clé, relit et range ses messages', async () => {
    const { conversations, collection, messagesOf } = setup();
    const upsert = collection.findOneAndUpdate;
    let crossed = false;
    collection.findOneAndUpdate = async (filter, update) => {
      if (!crossed) {
        crossed = true;
        // L'autre onglet crée la conversation entre la lecture du filtre et l'insertion : celle-ci bute sur l'_id.
        await upsert({ _id: ID, userId: 'u1', scoreId: 's1', live: true }, { $push: { messages: { $each: [user('premier')], $slice: -MESSAGES_MAX } }, $inc: { requests: 1 }, $set: { updatedAt: NOW }, $setOnInsert: { title: 'premier', createdAt: NOW } });
        throw Object.assign(new Error('E11000 duplicate key'), { code: 11000 });
      }
      return upsert(filter, update);
    };
    expect(await conversations.append('u1', exchange(ID, [user('second'), chopy('Fait.')]), later(1))).toEqual({ kind: 'appended', requests: 2, updatedAt: later(1) });
    expect(messagesOf(ID).map(({ text }) => text)).toEqual(['premier', 'second', 'Fait.']);
    expect(collection.docs.get(ID)).toMatchObject({ title: 'premier', createdAt: NOW });
  });

  it('une clé qui bute sans fin (document introuvable à la relecture) : taken après trois essais, rien n’est écrit', async () => {
    const { conversations, collection } = setup();
    let attempts = 0;
    collection.findOneAndUpdate = async () => {
      attempts++;
      throw Object.assign(new Error('E11000 duplicate key'), { code: 11000 });
    };
    expect(await conversations.append('u1', exchange(ID, [user('tempo 90')]), NOW)).toEqual({ kind: 'taken' });
    expect(attempts).toBe(3);
    expect(collection.docs.size).toBe(0);
  });

  it('upsert sans document rendu (Mongo ne rend rien) : taken, sans plafond ni titre', async () => {
    const { conversations, collection } = setup();
    collection.findOneAndUpdate = async () => ({ value: null, lastErrorObject: {} });
    expect(await conversations.append('u1', exchange(ID, [user('tempo 90')]), NOW)).toEqual({ kind: 'taken' });
    expect(collection.docs.size).toBe(0);
  });

  it('le titre se coupe à 80 caractères ; une conversation ouverte par Chopy seul le prend à la première demande', async () => {
    const { conversations, collection } = setup();
    await conversations.append('u1', exchange(ID, [user('a'.repeat(120))]), NOW);
    expect(collection.docs.get(ID)?.title).toBe('a'.repeat(TITLE_MAX));
    const other = '1c0b7a4f-2d3e-4f5a-9b8c-7d6e5f4a3b2c';
    await conversations.append('u1', exchange(other, [chopy('Bonjour')]), NOW);
    expect(collection.docs.get(other)).toMatchObject({ title: '', requests: 0 });
    await conversations.append('u1', exchange(other, [user('nuances')]), later(1));
    expect(collection.docs.get(other)).toMatchObject({ title: 'nuances', requests: 1 });
  });

  it('au-delà de 200 messages, les plus anciens tombent', async () => {
    const { conversations, collection } = setup();
    for (let index = 0; index < MESSAGES_MAX / 4 + 1; index++) await conversations.append('u1', exchange(ID, [1, 2, 3, 4].map((n) => user(`${index}.${n}`))), later(index));
    const messages = collection.docs.get(ID)?.messages as StoredMessage[];
    expect(messages).toHaveLength(MESSAGES_MAX);
    expect(messages[0]?.text).toBe('1.1');
    expect(collection.docs.get(ID)?.requests).toBe(MESSAGES_MAX + 4);
  });

  it('un id pris par un autre compte ou une autre transcription : taken, rien n’est écrit', async () => {
    const { conversations, collection } = setup();
    await conversations.append('u1', exchange(ID, [user('tempo 90')]), NOW);
    expect(await conversations.append('u2', exchange(ID, [user('volé')]), later(1))).toEqual({ kind: 'taken' });
    expect(await conversations.append('u1', exchange(ID, [user('ailleurs')], 's2'), later(1))).toEqual({ kind: 'taken' });
    expect(collection.docs.get(ID)).toMatchObject({ userId: 'u1', scoreId: 's1', requests: 1, updatedAt: NOW });
  });

  it('une conversation supprimée reste une pierre tombale : une écriture en vol ne la recrée pas', async () => {
    const { conversations, collection } = setup();
    await conversations.append('u1', exchange(ID, [user('tempo 90'), chopy('Fait.')]), NOW);
    await conversations.remove('u1', ID, later(1));
    expect(collection.docs.get(ID)).toMatchObject({ messages: [], title: '', deletedAt: later(1), updatedAt: later(1) });
    expect(collection.docs.get(ID)).not.toHaveProperty('scoreId');
    expect(collection.docs.get(ID)).not.toHaveProperty('createdAt');
    expect(collection.docs.get(ID)).not.toHaveProperty('live');
    expect(await conversations.append('u1', exchange(ID, [user('encore')]), later(2))).toEqual({ kind: 'deleted' });
    expect(await conversations.append('u1', exchange(ID, [user('tempo 90'), chopy('Fait.')]), later(2))).toEqual({ kind: 'deleted' });
    expect(await conversations.read('u1', ID)).toBeNull();
    expect(await conversations.list('u1', 's1')).toEqual([]);
  });

  it('supprimer est idempotent et ne touche jamais la conversation d’un autre compte', async () => {
    const { conversations, collection } = setup();
    await conversations.append('u1', exchange(ID, [user('tempo 90')]), NOW);
    await conversations.remove('u2', ID, later(1));
    expect(collection.docs.get(ID)).not.toHaveProperty('deletedAt');
    await conversations.remove('u1', ID, later(1));
    await conversations.remove('u1', ID, later(9));
    expect(collection.docs.get(ID)).toMatchObject({ deletedAt: later(1), updatedAt: later(1) });
    await conversations.remove('u1', '2d1c8b5a-3e4f-4a6b-8c9d-8e7f6a5b4c3d', later(2));
    expect(collection.docs.size).toBe(1);
  });

  it('lire : null pour l’id d’un autre compte', async () => {
    const { conversations } = setup();
    await conversations.append('u1', exchange(ID, [user('tempo 90')]), NOW);
    expect(await conversations.read('u2', ID)).toBeNull();
  });

  it('la liste : les conversations vivantes de la transcription, la plus récente d’abord, sans les messages', async () => {
    const { conversations } = setup();
    const ids = ['a', 'b', 'c'].map((letter) => `${letter}0000000-0000-4000-8000-000000000000`);
    await conversations.append('u1', exchange(ids[0]!, [user('premier')]), NOW);
    await conversations.append('u1', exchange(ids[1]!, [user('deuxième')]), later(1));
    await conversations.append('u1', exchange(ids[2]!, [user('autre partition')], 's2'), later(2));
    await conversations.append('u1', exchange(ids[0]!, [user('relance')]), later(3));
    expect(await conversations.list('u1', 's1')).toEqual([
      { id: ids[0], title: 'premier', requests: 2, updatedAt: later(3) },
      { id: ids[1], title: 'deuxième', requests: 1, updatedAt: later(1) },
    ]);
    expect(await conversations.list('u2', 's1')).toEqual([]);
  });

  it('à la 31e conversation vivante de la transcription, la moins récente passe en pierre tombale', async () => {
    const { conversations, collection } = setup();
    const id = (index: number) => `${String(index).padStart(8, '0')}-0000-4000-8000-000000000000`;
    for (let index = 0; index < LIVE_MAX; index++) await conversations.append('u1', exchange(id(index), [user(`n${index}`)]), later(index));
    await conversations.append('u1', exchange(id(99), [user('autre')], 's2'), later(40));
    expect(collection.docs.get(id(0))).not.toHaveProperty('deletedAt');
    await conversations.append('u1', exchange(id(0), [user('relance')]), later(50));
    await conversations.append('u1', exchange(id(LIVE_MAX), [user('nouvelle')]), later(60));
    expect(collection.docs.get(id(1))).toMatchObject({ deletedAt: later(60), messages: [] });
    expect(await conversations.list('u1', 's1')).toHaveLength(LIVE_MAX);
    expect(collection.docs.get(id(99))).not.toHaveProperty('deletedAt');
  });

  it('au-delà de 500 conversations vivantes dans le compte, toutes transcriptions, la moins récente passe en pierre tombale', async () => {
    const { conversations, collection } = setup();
    expect(ACCOUNT_LIVE_MAX).toBe(500);
    const id = (index: number) => `${String(index).padStart(8, '0')}-0000-4000-8000-000000000000`;
    for (let index = 0; index < ACCOUNT_LIVE_MAX; index++) await conversations.append('u1', exchange(id(index), [user(`n${index}`)], `s${index}`), later(index));
    await conversations.append('u2', exchange(id(9999), [user('autre compte')]), NOW);
    expect([...collection.docs.values()].filter((doc) => !('deletedAt' in doc))).toHaveLength(ACCOUNT_LIVE_MAX + 1);
    await conversations.append('u1', exchange(id(ACCOUNT_LIVE_MAX), [user('nouvelle')], 'neuve'), later(ACCOUNT_LIVE_MAX));
    expect(collection.docs.get(id(0))).toMatchObject({ deletedAt: later(ACCOUNT_LIVE_MAX), messages: [] });
    expect(collection.docs.get(id(0))).not.toHaveProperty('scoreId');
    expect(collection.docs.get(id(1))).not.toHaveProperty('deletedAt');
    expect(collection.docs.get(id(9999))).not.toHaveProperty('deletedAt');
  });

  it('annulée : seule la réponse appliquée de Chopy pour cette demande, chez ce compte, passe en « Annulée »', async () => {
    const { conversations, messagesOf } = setup();
    const other = '3e2d9c6b-4f5a-4b7c-9d8e-9f8a7b6c5d4e';
    await conversations.append('u1', exchange(ID, [user('tempo 90', { requestId: REQUEST_ID }), chopy('Fait.', { requestId: REQUEST_ID, result: 'applied' }), chopy('Autre.', { requestId: other, result: 'applied' })]), NOW);
    await conversations.append('u2', exchange('4f3e0d7c-5a6b-4c8d-8e9f-0a9b8c7d6e5f', [chopy('Fait.', { requestId: REQUEST_ID, result: 'applied' })]), NOW);
    await conversations.markUndone('u1', REQUEST_ID);
    const results = messagesOf(ID).map(({ result }) => result);
    expect(results).toEqual([undefined, 'undone', 'applied']);
    expect(messagesOf('4f3e0d7c-5a6b-4c8d-8e9f-0a9b8c7d6e5f')[0]?.result).toBe('applied');
  });

  it('une autre erreur Mongo que la clé en double remonte', async () => {
    const { conversations, collection } = setup();
    collection.findOneAndUpdate = async () => {
      throw new Error('réseau');
    };
    await expect(conversations.append('u1', exchange(ID, [user('tempo 90')]), NOW)).rejects.toThrow('réseau');
  });
});
