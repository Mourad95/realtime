import type { FeedCursor, FeedStore, PostEntry, PostStatus, RawFact } from '../src/feed/feed-store';
import type { SubjectUser } from '../src/feed/feed-subject';

export interface StoredPost {
  status: PostStatus;
  reason?: string;
  type: string;
}

const after = (fact: RawFact, cursor: FeedCursor) =>
  fact.recordedAt > cursor.recordedAt || (fact.recordedAt.getTime() === cursor.recordedAt.getTime() && fact._id > cursor.id);

const byJournalOrder = (a: RawFact, b: RawFact) =>
  a.recordedAt.getTime() - b.recordedAt.getTime() || (a._id < b._id ? -1 : a._id > b._id ? 1 : 0);

/** Le magasin du fil en mémoire, mêmes règles que `MongoFeedStore` (ordre, clé unique, point de reprise croissant). */
export class MemoryFeedStore implements FeedStore {
  readonly posts = new Map<string, StoredPost>();
  readonly users = new Map<string, SubjectUser>();
  checkpoint: Date | null = null;
  readonly reads: FeedCursor[] = [];

  constructor(public facts: RawFact[] = []) {}

  async readFacts(cursor: FeedCursor, limit: number): Promise<RawFact[]> {
    this.reads.push(cursor);
    return this.facts.filter((fact) => after(fact, cursor)).sort(byJournalOrder).slice(0, limit);
  }

  async settledIds(ids: readonly string[]): Promise<Set<string>> {
    return new Set(ids.filter((id) => this.posts.has(id)));
  }

  async claim(entry: PostEntry, status: 'processing' | 'skipped', reason?: string): Promise<boolean> {
    if (this.posts.has(entry.id)) return false;
    this.posts.set(entry.id, { status, type: entry.type, ...(reason === undefined ? {} : { reason }) });
    return true;
  }

  async settle(id: string, status: Exclude<PostStatus, 'processing'>, reason?: string): Promise<void> {
    const post = this.posts.get(id);
    if (post) this.posts.set(id, { ...post, status, ...(reason === undefined ? {} : { reason }) });
  }

  async release(id: string): Promise<void> {
    if (this.posts.get(id)?.status === 'processing') this.posts.delete(id);
  }

  async loadCheckpoint(): Promise<Date | null> {
    return this.checkpoint;
  }

  async saveCheckpoint(recordedAt: Date): Promise<void> {
    if (!this.checkpoint || recordedAt > this.checkpoint) this.checkpoint = recordedAt;
  }

  async findUser(userId: string): Promise<SubjectUser | null> {
    return this.users.get(userId) ?? null;
  }

  async processingIds(): Promise<string[]> {
    return [...this.posts].filter(([, post]) => post.status === 'processing').map(([id]) => id);
  }
}
