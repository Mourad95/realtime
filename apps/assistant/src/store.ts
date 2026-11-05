import { createHash } from 'node:crypto';
import type { Collection, Db } from 'mongodb';

/**
 * L'état de l'assistant dans sa propre base (spec Chopy §7) : compteurs de
 * quota, dépense du mois, journal des tours. Rien n'est lu ni écrit dans la
 * base du HUB.
 */

/** Modifications Chopy par mois et par plan (spec §7.1, maquette v2 §4 bis). */
export const MONTHLY = { free: 10, solo: 100, galaxy: 500, universe: 2000 } as const;
/** Appels au modèle, tous plans : un script ne vide pas un quota en une soirée. */
export const HOUR_MAX = 30;
export const DAY_MAX = 100;
export const JOURNAL_TTL_S = 30 * 24 * 3600;
const REQUEST_TTL_MS = 24 * 3600_000;

export type Plan = keyof typeof MONTHLY;

export interface Quota {
  plan: Plan;
  limit: number;
  used: number;
  /** La remise à zéro (ISO) : la recharge des crédits de transcription, sinon le 1er du mois. */
  renewsAt: string;
}

export type Throttled = { reason: 'quota_hour' | 'quota_day'; resetsAt: Date };

interface Counter {
  _id: string;
  count: number;
  expiresAt: Date;
  /** Empreinte de la demande, sur le compteur d'un `requestId` : jamais le texte. */
  digest?: string;
}

/** Une demande comptée : son identifiant, son texte, et si c'est le nouvel essai après des commandes invalides. */
export interface CountedTurn {
  requestId: string;
  request: string;
  retry: boolean;
}

const digestOf = (request: string) => createHash('sha256').update(request).digest('hex');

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
const MONTH_MS = 30 * 24 * 3600_000;

/**
 * La fin de la période du quota : la prochaine recharge des crédits de
 * transcription que rend le HUB (`renewsAt` de l'identité), pour que Chopy et
 * les crédits repartent le même jour. Sans recharge (gratuit, essai, pause) :
 * le 1er du mois suivant (UTC).
 */
export function periodEnd(renewsAt: string | null, now: Date): Date {
  return renewsAt ? new Date(renewsAt) : new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
}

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

  /** La période porte le nom de sa fin : le HUB recharge, la date change, le compteur repart de zéro. */
  async quota(userId: string, plan: Plan, renewsAt: string | null, now: Date): Promise<Quota> {
    const end = periodEnd(renewsAt, now);
    const counter = await this.counters.findOne({ _id: `${userId}:p:${end.toISOString()}` });
    return { plan, limit: MONTHLY[plan], used: counter?.count ?? 0, renewsAt: end.toISOString() };
  }

  /**
   * Compte une demande qui modifie la partition et rend le total du mois. Son nouvel essai (même
   * identifiant, même texte, une seule fois, spec §5.4) ne recompte pas ; tout autre
   * réemploi d'un identifiant compte, pour qu'il ne contourne pas le forfait.
   */
  async count(userId: string, turn: CountedTurn, renewsAt: string | null, now: Date): Promise<number> {
    const digest = digestOf(turn.request);
    const request = await this.bump(`${userId}:r:${turn.requestId}`, new Date(now.getTime() + REQUEST_TTL_MS), { digest });
    const end = periodEnd(renewsAt, now);
    const periodId = `${userId}:p:${end.toISOString()}`;
    if (turn.retry && request.count === 2 && request.digest === digest) return (await this.counters.findOne({ _id: periodId }))?.count ?? 0;
    return (await this.bump(periodId, new Date(end.getTime() + MONTH_MS))).count;
  }

  /** La demande a déjà été comptée une fois, et une seule : son nouvel essai passe même au forfait épuisé. */
  async retrying(userId: string, turn: Omit<CountedTurn, 'retry'>): Promise<boolean> {
    const counter = await this.counters.findOne({ _id: `${userId}:r:${turn.requestId}` });
    return counter?.count === 1 && counter.digest === digestOf(turn.request);
  }

  /**
   * Prend une place dans les limites du jour et de l'heure (UTC), pour tout
   * appel au modèle. Un dépassement rend la place prise : un client refusé ne
   * consomme rien.
   */
  async throttle(userId: string, now: Date): Promise<Throttled | null> {
    const day = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1));
    const hour = new Date(Math.floor(now.getTime() / 3600_000) * 3600_000 + 3600_000);
    const windows = [
      { id: `${userId}:d:${isoDay(now)}`, limit: DAY_MAX, ttlMs: 26 * 3600_000, reason: 'quota_day' as const, resetsAt: day },
      { id: `${userId}:h:${isoHour(now)}`, limit: HOUR_MAX, ttlMs: 2 * 3600_000, reason: 'quota_hour' as const, resetsAt: hour },
    ];
    const taken: string[] = [];
    for (const { id, limit, ttlMs, reason, resetsAt } of windows) {
      const counter = await this.bump(id, new Date(now.getTime() + ttlMs));
      taken.push(id);
      if (counter.count > limit) {
        await this.counters.updateMany({ _id: { $in: taken } }, { $inc: { count: -1 } });
        return { reason, resetsAt };
      }
    }
    return null;
  }

  private async bump(_id: string, expiresAt: Date, extra: Pick<Counter, 'digest'> = {}): Promise<Counter> {
    const counter = await this.counters.findOneAndUpdate({ _id }, { $inc: { count: 1 }, $setOnInsert: { expiresAt, ...extra } }, { upsert: true, returnDocument: 'after' });
    return counter ?? { _id, count: 1, expiresAt, ...extra };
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
