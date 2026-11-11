import type { Collection, Db } from 'mongodb';

/**
 * L'historique des conversations de Chopy, par transcription (spec 2026-11-11-chopy-historique-conversations §4.1) :
 * un document par conversation, sous l'id que le front a tiré. Le service n'y range que le texte affiché ; jamais le
 * contexte de partition, les commandes, le cookie ni l'adresse électronique.
 *
 * Une conversation supprimée reste en pierre tombale (messages et titre vidés, `deletedAt`) : une écriture en vol sur
 * son id ne la recrée pas. Tout expire 12 mois après `updatedAt`, pierres tombales comprises.
 */

export const CONVERSATION_TTL_S = 365 * 24 * 3600;
export const MESSAGES_MAX = 200;
export const LIVE_MAX = 30;
export const TITLE_MAX = 80;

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
  scoreId: string;
  title: string;
  requests: number;
  createdAt: Date;
  updatedAt: Date;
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

const LIVE = { deletedAt: { $exists: false } } as const;

/** La première demande de l'écriture, coupée : le titre d'une conversation qui commence. */
const titleOf = (messages: StoredMessage[]) => messages.find((message) => message.role === 'user')?.text.slice(0, TITLE_MAX) ?? '';

export class AssistantConversations {
  private readonly conversations: Collection<StoredConversation>;

  constructor(db: Db) {
    this.conversations = db.collection<StoredConversation>('assistant_conversations');
  }

  async ensureIndexes(): Promise<void> {
    await this.conversations.createIndex({ userId: 1, scoreId: 1, updatedAt: -1 });
    await this.conversations.createIndex({ updatedAt: 1 }, { expireAfterSeconds: CONVERSATION_TTL_S });
    await this.conversations.createIndex({ userId: 1 });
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
   * transcription et l'absence de pierre tombale : un id pris ailleurs, ou supprimé, écarte le document et l'upsert bute
   * sur la clé (E11000) ; la relecture dit lequel des deux. Les 200 derniers messages restent.
   */
  async append(userId: string, { id, scoreId, messages }: AppendedMessages, now: Date): Promise<Appended> {
    try {
      const { value, lastErrorObject } = await this.conversations.findOneAndUpdate(
        { _id: id, userId, scoreId, ...LIVE },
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
      if (!isDuplicateKey(error)) throw error;
      const existing = await this.conversations.findOne({ _id: id }, { projection: { userId: 1, deletedAt: 1 } });
      return existing?.userId === userId && existing.deletedAt ? { kind: 'deleted' } : { kind: 'taken' };
    }
  }

  /** Une conversation ouverte sans demande (un message de Chopy seul) prend son titre à la première demande. */
  private async entitle(userId: string, id: string, messages: StoredMessage[]): Promise<void> {
    const title = titleOf(messages);
    if (title) await this.conversations.updateOne({ _id: id, userId, title: '' }, { $set: { title } });
  }

  /** À la création de la 31e conversation vivante de la transcription, les moins récentes au-delà de 30 passent en pierre tombale. */
  private async trim(userId: string, scoreId: string, now: Date): Promise<void> {
    const beyond = await this.conversations.find({ userId, scoreId, ...LIVE }, { projection: { _id: 1 } }).sort({ updatedAt: -1 }).skip(LIVE_MAX).toArray();
    if (beyond.length) await this.bury({ _id: { $in: beyond.map(({ _id }) => _id) }, userId }, now);
  }

  /** Supprime la conversation de ce compte : idempotent, une conversation absente ou déjà supprimée ne change rien. */
  async remove(userId: string, id: string, now: Date): Promise<void> {
    await this.bury({ _id: id, userId }, now);
  }

  private async bury(filter: { _id: string | { $in: string[] }; userId: string }, now: Date): Promise<void> {
    await this.conversations.updateMany({ ...filter, ...LIVE }, { $set: { messages: [], title: '', deletedAt: now, updatedAt: now } });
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
