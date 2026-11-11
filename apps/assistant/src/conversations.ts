import type { Collection, Db } from 'mongodb';
import { ensureTtlIndex } from './ttl-index';

/**
 * L'historique des conversations de Chopy, par transcription (spec 2026-11-11-chopy-historique-conversations §4.1) :
 * un document par conversation, sous l'id que le front a tiré. Le service n'y range que le texte affiché ; jamais le
 * contexte de partition, les commandes, le cookie ni l'adresse électronique.
 *
 * Une conversation vivante porte `live: true`. Supprimée, elle reste en pierre tombale (marqueur, messages, titre et
 * transcription retirés, `deletedAt`) : une écriture en vol sur son id ne la recrée pas. Elle expire 30 jours après la suppression ; une conversation vivante,
 * 30 jours après son dernier message (`updatedAt`), décision de Joris du 2026-11-11 pour borner le stockage.
 */

export const CONVERSATION_TTL_S = 30 * 24 * 3600;
/** Une pierre tombale n'arrête que les écritures en vol (réponse de Chopy, `keepalive` au rechargement) : 30 jours suffisent. */
export const TOMBSTONE_TTL_S = 30 * 24 * 3600;
export const MESSAGES_MAX = 200;
export const LIVE_MAX = 30;
/** Les conversations vivantes d'un compte, toutes transcriptions : `scoreId` est une chaîne libre, le plafond par transcription ne borne rien seul. */
export const ACCOUNT_LIVE_MAX = 500;
export const TITLE_MAX = 80;
/** Un ajout qui bute sur son propre document (deux premiers ajouts croisés) se rejoue ; au-delà, refus. */
const APPEND_ATTEMPTS = 3;

export interface StoredMessage {
  id: string;
  role: 'user' | 'chopy';
  text: string;
  at: Date;
  surface: 'score' | 'roll';
  requestId?: string;
  bars?: number[];
  result?: 'applied' | 'undone';
}

export interface StoredConversation {
  _id: string;
  userId: string;
  /** Retiré de la pierre tombale, qui sort ainsi de la liste et du plafond de la transcription. */
  scoreId?: string;
  title: string;
  requests: number;
  createdAt?: Date;
  updatedAt: Date;
  /** Posé à la création (égalité du filtre recopiée par l'upsert), retiré à la suppression : l'index partiel du plafond par compte ne porte que les vivantes. */
  live?: true;
  deletedAt?: Date;
  messages: StoredMessage[];
}

export interface ConversationSummary {
  id: string;
  title: string;
  requests: number;
  updatedAt: Date;
}

/** L'issue d'un ajout : le compte de demandes à jour, ou le refus (`taken` : l'id est à un autre compte ou une autre transcription). */
export type Appended = { kind: 'appended'; requests: number; updatedAt: Date } | { kind: 'deleted' } | { kind: 'taken' };

/** Les messages d'un échange, pour la conversation `id` de la transcription `scoreId`. */
export interface AppendedMessages {
  id: string;
  scoreId: string;
  messages: StoredMessage[];
}

const isDuplicateKey = (error: unknown) => typeof error === 'object' && error !== null && 'code' in error && error.code === 11000;

const LIVE = { live: true } as const;

/** La première demande de l'écriture, coupée : le titre d'une conversation qui commence. */
const titleOf = (messages: StoredMessage[]) => messages.find((message) => message.role === 'user')?.text.slice(0, TITLE_MAX) ?? '';

export class AssistantConversations {
  private readonly conversations: Collection<StoredConversation>;

  constructor(db: Db) {
    this.conversations = db.collection<StoredConversation>('assistant_conversations');
  }

  async ensureIndexes(): Promise<void> {
    await this.conversations.createIndex({ userId: 1, scoreId: 1, updatedAt: -1 });
    // Posé à 365 jours avant le 2026-11-11 (préprod) : `ensureTtlIndex` le remet à la durée du code.
    await ensureTtlIndex(this.conversations, { updatedAt: 1 }, CONVERSATION_TTL_S);
    // Index TTL : un document sans `deletedAt` (une conversation vivante) n'expire pas par celui-ci.
    await this.conversations.createIndex({ deletedAt: 1 }, { expireAfterSeconds: TOMBSTONE_TTL_S });
    // Le plafond du compte trie ses vivantes par date, toutes transcriptions. Partiel et avec `_id`, il répond sans lire un
    // document (mongod 8.2.6, explain : 0 document lu contre un par conversation du compte, pierres tombales comprises).
    // La purge du compte lit le préfixe `userId` du premier index, qui porte aussi les pierres tombales.
    await this.conversations.createIndex({ userId: 1, updatedAt: -1, _id: 1 }, { partialFilterExpression: LIVE });
  }

  /** Les conversations vivantes de la transcription, la plus récente d'abord, sans leurs messages. */
  async list(userId: string, scoreId: string): Promise<ConversationSummary[]> {
    const found = await this.conversations
      .find({ userId, scoreId, ...LIVE }, { projection: { title: 1, requests: 1, updatedAt: 1 } })
      .sort({ updatedAt: -1 })
      .limit(LIVE_MAX)
      .toArray();
    return found.map(({ _id, title, requests, updatedAt }) => ({ id: _id, title, requests, updatedAt }));
  }

  /** La conversation de ce compte ; `null` absente, supprimée ou à un autre compte, sans différence visible. */
  async read(userId: string, id: string): Promise<Pick<StoredConversation, '_id' | 'scoreId' | 'title' | 'messages'> | null> {
    return this.conversations.findOne({ _id: id, userId, ...LIVE }, { projection: { scoreId: 1, title: 1, messages: 1 } });
  }

  /**
   * Ajoute les messages d'un échange, et crée la conversation au premier appel. Le filtre porte le compte, la
   * transcription, l'absence de pierre tombale et l'absence des messages déjà rangés : un id pris ailleurs, supprimé, ou
   * un échange déjà rangé écarte le document, et l'upsert bute sur la clé (E11000). La relecture dit lequel : refus,
   * échange déjà là (rien à refaire), ou course avec un autre ajout du même compte (on rejoue ce qui manque).
   */
  async append(userId: string, { id, scoreId, messages }: AppendedMessages, now: Date): Promise<Appended> {
    let pending = messages;
    for (let attempt = 0; attempt < APPEND_ATTEMPTS; attempt++) {
      const appended = await this.upsert(userId, { id, scoreId, messages: pending }, now);
      if (appended) return appended;
      const seen = await this.conversations.findOne({ _id: id }, { projection: { userId: 1, scoreId: 1, deletedAt: 1, requests: 1, updatedAt: 1, 'messages.id': 1 } });
      if (!seen) continue;
      if (seen.userId !== userId) return { kind: 'taken' };
      if (seen.deletedAt) return { kind: 'deleted' };
      if (seen.scoreId !== scoreId) return { kind: 'taken' };
      const stored = new Set(seen.messages.map((message) => message.id));
      pending = pending.filter((message) => !stored.has(message.id));
      if (!pending.length) return { kind: 'appended', requests: seen.requests, updatedAt: seen.updatedAt };
    }
    return { kind: 'taken' };
  }

  /** Un essai d'ajout ; `null` quand l'upsert bute sur la clé. */
  private async upsert(userId: string, { id, scoreId, messages }: AppendedMessages, now: Date): Promise<Appended | null> {
    try {
      const { value, lastErrorObject } = await this.conversations.findOneAndUpdate(
        { _id: id, userId, scoreId, ...LIVE, messages: { $not: { $elemMatch: { id: { $in: messages.map((message) => message.id) } } } } },
        {
          $push: { messages: { $each: messages, $slice: -MESSAGES_MAX } },
          $inc: { requests: messages.filter((message) => message.role === 'user').length },
          $set: { updatedAt: now },
          $setOnInsert: { title: titleOf(messages), createdAt: now },
        },
        { upsert: true, returnDocument: 'after', includeResultMetadata: true, projection: { title: 1, requests: 1, updatedAt: 1 } },
      );
      if (!value) return { kind: 'taken' };
      if (lastErrorObject?.updatedExisting === false) await this.trim(userId, scoreId, now);
      if (value.title === '') await this.entitle(userId, id, messages);
      return { kind: 'appended', requests: value.requests, updatedAt: value.updatedAt };
    } catch (error) {
      if (isDuplicateKey(error)) return null;
      throw error;
    }
  }

  /** Une conversation ouverte sans demande (un message de Chopy seul) prend son titre à la première demande. */
  private async entitle(userId: string, id: string, messages: StoredMessage[]): Promise<void> {
    const title = titleOf(messages);
    if (title) await this.conversations.updateOne({ _id: id, userId, title: '' }, { $set: { title } });
  }

  /**
   * À la création d'une conversation, les moins récentes passent en pierre tombale : au-delà de 30 vivantes dans la
   * transcription, puis au-delà de 500 dans le compte.
   */
  private async trim(userId: string, scoreId: string, now: Date): Promise<void> {
    await this.buryBeyond({ userId, scoreId }, LIVE_MAX, now);
    await this.buryBeyond({ userId }, ACCOUNT_LIVE_MAX, now);
  }

  private async buryBeyond(filter: { userId: string; scoreId?: string }, keep: number, now: Date): Promise<void> {
    const beyond = await this.conversations.find({ ...filter, ...LIVE }, { projection: { _id: 1 } }).sort({ updatedAt: -1 }).skip(keep).toArray();
    if (beyond.length) await this.bury({ _id: { $in: beyond.map(({ _id }) => _id) }, userId: filter.userId }, now);
  }

  /** Supprime la conversation de ce compte : idempotent, une conversation absente ou déjà supprimée ne change rien. */
  async remove(userId: string, id: string, now: Date): Promise<void> {
    await this.bury({ _id: id, userId }, now);
  }

  private async bury(filter: { _id: string | { $in: string[] }; userId: string }, now: Date): Promise<void> {
    await this.conversations.updateMany({ ...filter, ...LIVE }, {
      $set: { messages: [], title: '', deletedAt: now, updatedAt: now },
      $unset: { scoreId: true, createdAt: true, live: true },
    });
  }

  /** Purge du compte supprimé : toutes ses conversations, pierres tombales comprises (préfixe `userId` du premier index). */
  async erase(userId: string): Promise<number> {
    return (await this.conversations.deleteMany({ userId })).deletedCount;
  }

  /** La modification de cette demande est annulée : la réponse appliquée de Chopy qui la porte passe en « Annulée ». */
  async markUndone(userId: string, requestId: string): Promise<void> {
    await this.conversations.updateMany(
      { userId, messages: { $elemMatch: { role: 'chopy', requestId, result: 'applied' } } },
      { $set: { 'messages.$[m].result': 'undone' } },
      { arrayFilters: [{ 'm.role': 'chopy', 'm.requestId': requestId, 'm.result': 'applied' }] },
    );
  }
}
