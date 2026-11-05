import type { Collection, Db } from 'mongodb';

/**
 * L'état de l'assistant dans sa propre base (spec Chopy §7) : compteurs de
 * quota, dépense du mois, journal des tours. Rien n'est lu ni écrit dans la
 * base du HUB.
 */

export const QUOTAS = { free: { day: 20, hour: 30 }, paid: { day: 200, hour: 30 } } as const;
export const JOURNAL_TTL_S = 30 * 24 * 3600;

export type Plan = keyof typeof QUOTAS;

interface Counter {
  _id: string;
  count: number;
  expiresAt: Date;
}

interface Budget {
  _id: string;
  usd: number;
  alerted: boolean;
}

export interface JournalEntry {
  at: Date;
  userId: string;
  catalogVersion: string;
  model: string;
  usage: { input: number; cacheRead: number; cacheWrite: number; output: number } | null;
  costUsd: number;
  latencyMs: number;
  result: 'commands' | 'refuse' | 'clarify' | 'invalid' | 'provider_error';
  /** Le code rendu, ou l'erreur du fournisseur. */
  code?: string;
  /** La question de `clarify`, jamais renvoyée au client. */
  question?: string;
  retry?: string;
  request: string;
}

const isoDay = (now: Date) => now.toISOString().slice(0, 10);
const isoHour = (now: Date) => now.toISOString().slice(0, 13);
export const monthKey = (now: Date) => now.toISOString().slice(0, 7);

export class AssistantStore {
  private readonly counters: Collection<Counter>;
  private readonly budgets: Collection<Budget>;
  private readonly journal: Collection<JournalEntry>;

  constructor(db: Db) {
    this.counters = db.collection<Counter>('assistant_quota');
    this.budgets = db.collection<Budget>('assistant_budget');
    this.journal = db.collection<JournalEntry>('assistant_journal');
  }

  async ensureIndexes(): Promise<void> {
    await this.counters.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 });
    await this.journal.createIndex({ at: 1 }, { expireAfterSeconds: JOURNAL_TTL_S });
    await this.journal.createIndex({ userId: 1, at: -1 });
  }

  /**
   * Prend une place dans le quota du jour et de l'heure (UTC). Un dépassement
   * rend la place prise : un client refusé ne consomme rien.
   */
  async take(userId: string, plan: Plan, now: Date): Promise<boolean> {
    const windows = [
      { id: `${userId}:d:${isoDay(now)}`, limit: QUOTAS[plan].day, ttlMs: 26 * 3600_000 },
      { id: `${userId}:h:${isoHour(now)}`, limit: QUOTAS[plan].hour, ttlMs: 2 * 3600_000 },
    ];
    const taken: string[] = [];
    for (const { id, limit, ttlMs } of windows) {
      const counter = await this.counters.findOneAndUpdate(
        { _id: id },
        { $inc: { count: 1 }, $setOnInsert: { expiresAt: new Date(now.getTime() + ttlMs) } },
        { upsert: true, returnDocument: 'after' },
      );
      taken.push(id);
      if ((counter?.count ?? 0) > limit) {
        await this.counters.updateMany({ _id: { $in: taken } }, { $inc: { count: -1 } });
        return false;
      }
    }
    return true;
  }

  async spent(now: Date): Promise<number> {
    return (await this.budgets.findOne({ _id: monthKey(now) }))?.usd ?? 0;
  }

  /**
   * Ajoute le coût du tour au mois. Rend `true` une seule fois par mois, au
   * premier tour qui franchit `alertAtUsd` : l'appelant alerte alors.
   */
  async spend(usd: number, now: Date, alertAtUsd: number): Promise<boolean> {
    const _id = monthKey(now);
    const budget = await this.budgets.findOneAndUpdate({ _id }, { $inc: { usd }, $setOnInsert: { alerted: false } }, { upsert: true, returnDocument: 'after' });
    if (!budget || budget.alerted || budget.usd < alertAtUsd) return false;
    const claimed = await this.budgets.updateOne({ _id, alerted: false }, { $set: { alerted: true } });
    return claimed.modifiedCount === 1;
  }

  async record(entry: JournalEntry): Promise<void> {
    await this.journal.insertOne(entry);
  }
}
