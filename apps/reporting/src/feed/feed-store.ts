/**
 * L'état du fil dans Mongo. Le journal `facts` et `users` (base de hub/api)
 * ne sont que lus ; le fil écrit dans sa propre base :
 *
 * - `feed_posts` : un document par fait réglé, sous son eventId. L'insérer
 *   avant de poster réserve le fait : un second lecteur, ou une reprise après
 *   un arrêt brutal, tombe sur la clé et ne poste pas une seconde fois ;
 * - `feed_checkpoint` : le `recordedAt` du dernier fait traité, horloge de
 *   hub/api. Il ne fait qu'avancer.
 */
import { ObjectId, type Collection, type Db } from 'mongodb';
import { FEED_FACT_TYPES } from './feed-fact';
import { GIFT_CARD_SOLD_TYPE } from './giftcard-sold';
import { STORE_EVENT_TYPE } from './store-event-fact';
import type { SubjectUser } from './feed-subject';

export type PostStatus = 'processing' | 'sent' | 'skipped' | 'failed' | 'uncertain';

/** Position dans le journal, triée par (recordedAt, _id). */
export interface FeedCursor {
  recordedAt: Date;
  id: string;
}

/** Un document du journal, avant validation. */
export interface RawFact {
  _id: string;
  recordedAt: Date;
  [field: string]: unknown;
}

export interface PostEntry {
  id: string;
  type: string;
  recordedAt: Date;
}

export interface FeedStore {
  /**
   * Les faits du fil strictement après `after`, dans l'ordre du journal. Les
   * `store.event` n'en font partie que s'ils sont écrits à `storeEventsSince`
   * ou après ; `null` : aucun. Les `giftcard.sold` en font tous partie.
   */
  readFacts(after: FeedCursor, limit: number, storeEventsSince: Date | null): Promise<RawFact[]>;
  /** Parmi `ids`, ceux qui ont déjà un document dans `feed_posts`, quel que soit son statut. */
  settledIds(ids: readonly string[]): Promise<Set<string>>;
  /** Insère le document du fait ; `false` s'il existait déjà. */
  claim(entry: PostEntry, status: 'processing' | 'skipped', reason?: string): Promise<boolean>;
  settle(id: string, status: Exclude<PostStatus, 'processing'>, reason?: string): Promise<void>;
  /** Rend un fait réservé dont rien n'est parti, pour qu'il soit repris. */
  release(id: string): Promise<void>;
  loadCheckpoint(): Promise<Date | null>;
  saveCheckpoint(recordedAt: Date): Promise<void>;
  /** Le début des `store.event` du fil, posé une fois pour toutes à la première lecture. */
  loadStoreEventsSince(): Promise<Date | null>;
  saveStoreEventsSince(since: Date): Promise<void>;
  findUser(userId: string): Promise<SubjectUser | null>;
  /** Les réservations jamais réglées : un arrêt brutal entre la réservation et le post. */
  processingIds(): Promise<string[]>;
}

interface FeedPostDocument {
  _id: string;
  status: PostStatus;
  reason?: string;
  type: string;
  recordedAt: Date;
  at: Date;
}

interface CheckpointDocument {
  _id: string;
  recordedAt: Date;
}

export const FEED_POSTS_TTL_SECONDS = 90 * 24 * 3600;
const CHECKPOINT_ID = 'feed';
const STORE_EVENTS_SINCE_ID = 'feed_store_events_since';
const isDuplicateKey = (error: unknown) => (error as { code?: unknown } | null)?.code === 11000;

export class MongoFeedStore implements FeedStore {
  private readonly facts: Collection<RawFact>;
  private readonly users: Collection<SubjectUser & { _id: ObjectId }>;
  private readonly posts: Collection<FeedPostDocument>;
  private readonly checkpoints: Collection<CheckpointDocument>;

  constructor(factsDb: Db, reportingDb: Db, private readonly now: () => Date = () => new Date()) {
    this.facts = factsDb.collection('facts');
    this.users = factsDb.collection('users');
    this.posts = reportingDb.collection('feed_posts');
    this.checkpoints = reportingDb.collection('feed_checkpoint');
  }

  /** Index de la base du fil. L'index de lecture de `facts` appartient à hub/api (`feed_by_recorded_at`). */
  async ensureIndexes(): Promise<void> {
    await this.posts.createIndex({ at: 1 }, { name: 'feed_posts_ttl', expireAfterSeconds: FEED_POSTS_TTL_SECONDS });
    await this.posts.createIndex(
      { status: 1 },
      { name: 'feed_posts_processing', partialFilterExpression: { status: 'processing' } },
    );
  }

  readFacts(after: FeedCursor, limit: number, storeEventsSince: Date | null): Promise<RawFact[]> {
    const accountFacts = { type: { $in: [...FEED_FACT_TYPES] }, relay: 'queue' };
    const storeEvents = storeEventsSince ? [{ type: STORE_EVENT_TYPE, recordedAt: { $gte: storeEventsSince } }] : [];
    return this.facts
      .find({
        $and: [
          { $or: [{ recordedAt: { $gt: after.recordedAt } }, { recordedAt: after.recordedAt, _id: { $gt: after.id } }] },
          { $or: [accountFacts, { type: GIFT_CARD_SOLD_TYPE }, ...storeEvents] },
        ],
      })
      .sort({ recordedAt: 1, _id: 1 })
      .limit(limit)
      .toArray();
  }

  async settledIds(ids: readonly string[]): Promise<Set<string>> {
    if (ids.length === 0) return new Set();
    const docs = await this.posts.find({ _id: { $in: [...ids] } }, { projection: { _id: 1 } }).toArray();
    return new Set(docs.map((doc) => doc._id));
  }

  async claim(entry: PostEntry, status: 'processing' | 'skipped', reason?: string): Promise<boolean> {
    const doc: FeedPostDocument = { _id: entry.id, status, type: entry.type, recordedAt: entry.recordedAt, at: this.now() };
    try {
      await this.posts.insertOne(reason === undefined ? doc : { ...doc, reason });
      return true;
    } catch (error) {
      if (isDuplicateKey(error)) return false;
      throw error;
    }
  }

  async settle(id: string, status: Exclude<PostStatus, 'processing'>, reason?: string): Promise<void> {
    const fields = reason === undefined ? { status, at: this.now() } : { status, reason, at: this.now() };
    await this.posts.updateOne({ _id: id }, { $set: fields });
  }

  async release(id: string): Promise<void> {
    await this.posts.deleteOne({ _id: id, status: 'processing' });
  }

  async loadCheckpoint(): Promise<Date | null> {
    const doc = await this.checkpoints.findOne({ _id: CHECKPOINT_ID });
    return doc?.recordedAt ?? null;
  }

  async saveCheckpoint(recordedAt: Date): Promise<void> {
    await this.checkpoints.updateOne({ _id: CHECKPOINT_ID }, { $max: { recordedAt } }, { upsert: true });
  }

  async loadStoreEventsSince(): Promise<Date | null> {
    const doc = await this.checkpoints.findOne({ _id: STORE_EVENTS_SINCE_ID });
    return doc?.recordedAt ?? null;
  }

  /** `$setOnInsert` : deux instances au démarrage ne se disputent pas la date. */
  async saveStoreEventsSince(since: Date): Promise<void> {
    await this.checkpoints.updateOne({ _id: STORE_EVENTS_SINCE_ID }, { $setOnInsert: { recordedAt: since } }, { upsert: true });
  }

  findUser(userId: string): Promise<SubjectUser | null> {
    return this.users.findOne({ _id: new ObjectId(userId) }, { projection: { _id: 0, email: 1, marketingExcluded: 1, isInternal: 1 } });
  }

  async processingIds(): Promise<string[]> {
    const docs = await this.posts.find({ status: 'processing' }, { projection: { _id: 1 } }).toArray();
    return docs.map((doc) => doc._id);
  }
}
