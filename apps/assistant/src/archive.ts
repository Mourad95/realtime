import { createHmac, randomBytes } from 'node:crypto';
import { gunzipSync, gzipSync } from 'node:zlib';
import { Binary, type Collection, type Db } from 'mongodb';
import type { JournalEntry } from './journal';

/**
 * L'archive du journal de Chopy : de quoi relire un an de demandes et de réponses pour améliorer les versions
 * suivantes, sans stockage qui gonfle. Chaque jour clos devient un document, ses tours en JSON Lines compressés
 * (gzip 9), l'utilisateur remplacé par un pseudonyme stable (HMAC d'un sel tiré une fois et gardé en base) ; le
 * document expire seul au bout d'un an. Chaque jour archivé ajoute aussi ses chiffres aux statistiques du mois,
 * gardées sans limite : quelques centaines d'octets par mois.
 *
 * Un jour s'archive du 29e jour (encore entier dans le journal chaud, gardé 30 jours) à l'avant-veille : la veille
 * peut encore recevoir les marques « appliquée » et « annulée » du front. Plusieurs passages ou instances
 * n'archivent un jour qu'une fois : le premier `insertOne` gagne, les autres prennent la clé en double et
 * n'ajoutent rien aux statistiques.
 */

export const ARCHIVE_TTL_DAYS = 365;
export const ARCHIVE_EVERY_MS = 6 * 3600 * 1000;
const DAY_MS = 24 * 3600 * 1000;
const OLDEST_DAY = 29;
const NEWEST_DAY = 2;
const TOKENS = ['input', 'cacheRead', 'cacheWrite', 'output'] as const;

interface ArchivedDay {
  /** `AAAA-MM-JJ`, en UTC. */
  _id: string;
  count: number;
  users: number;
  /** Un tour par ligne, en JSON, dans l'ordre : `user` remplace `userId`. */
  gz: Binary;
  expiresAt: Date;
}

interface Meta {
  _id: string;
  salt: Binary;
}

/** Les compteurs d'un mois (`_id` = `AAAA-MM`), tenus par `$inc`. */
interface MonthStats {
  _id: string;
}

/** Un tour archivé : les champs de `JournalEntry` sauf `userId`, dates en ISO, et `user`, le pseudonyme. */
export type ArchivedLine = Record<string, unknown> & { at: string; user: string };

export interface ArchiveLogger {
  log(text: string): void;
  error(text: string): void;
}

const dayOf = (date: Date): string => date.toISOString().slice(0, 10);
const startOf = (day: string): Date => new Date(`${day}T00:00:00Z`);
const statKey = (value: string): string => value.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 64) || '_';
const isDuplicate = (error: unknown): boolean => (error as { code?: unknown } | null)?.code === 11000;
const pseudonym = (salt: Uint8Array, userId: string): string => createHmac('sha256', salt).update(userId).digest('hex').slice(0, 16);

function candidates(now: Date): string[] {
  const today = startOf(dayOf(now)).getTime();
  const days: string[] = [];
  for (let back = OLDEST_DAY; back >= NEWEST_DAY; back -= 1) days.push(dayOf(new Date(today - back * DAY_MS)));
  return days;
}

export function readDay(gz: Binary | Uint8Array): ArchivedLine[] {
  const bytes = gz instanceof Binary ? gz.buffer : gz;
  return gunzipSync(bytes)
    .toString('utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as ArchivedLine);
}

function count(inc: Record<string, number>, field: string, values: (string | undefined)[]): void {
  for (const value of values) {
    if (value === undefined) continue;
    const path = `${field}.${statKey(value)}`;
    inc[path] = (inc[path] ?? 0) + 1;
  }
}

const sum = (entries: JournalEntry[], value: (entry: JournalEntry) => number): number => entries.reduce((total, entry) => total + value(entry), 0);
const having = (entries: JournalEntry[], field: keyof JournalEntry): number => entries.filter((entry) => entry[field] !== undefined).length;

/**
 * Les chiffres d'un jour non vide, à ajouter à ceux du mois. `days` compte les jours actifs ; `userDays` et
 * `conversations` comptent par jour (un utilisateur actif deux jours compte deux fois).
 */
export function tally(entries: JournalEntry[]): Record<string, number> {
  const inc: Record<string, number> = {
    days: 1,
    turns: entries.length,
    userDays: new Set(entries.map((entry) => entry.userId)).size,
    conversations: new Set(entries.flatMap((entry) => entry.conversationId ?? [])).size,
    retries: having(entries, 'retry'),
    costUsd: sum(entries, (entry) => entry.costUsd),
    latencyMs: sum(entries, (entry) => entry.latencyMs),
    applied: having(entries, 'appliedAt'),
    undone: having(entries, 'undoneAt'),
  };
  for (const token of TOKENS) inc[`tokens.${token}`] = sum(entries, (entry) => entry.usage?.[token] ?? 0);
  count(inc, 'result', entries.map((entry) => entry.result));
  count(inc, 'code', entries.map((entry) => entry.code));
  count(inc, 'command', entries.flatMap((entry) => entry.commands ?? []));
  count(inc, 'lang', entries.map((entry) => entry.lang));
  count(inc, 'app', entries.map((entry) => entry.app));
  count(inc, 'plan', entries.map((entry) => entry.plan));
  return inc;
}

export class JournalArchive {
  private readonly journal: Collection<JournalEntry>;
  private readonly days: Collection<ArchivedDay>;
  private readonly meta: Collection<Meta>;
  private readonly stats: Collection<MonthStats>;
  private salt?: Promise<Uint8Array>;

  constructor(db: Db) {
    this.journal = db.collection<JournalEntry>('assistant_journal');
    this.days = db.collection<ArchivedDay>('assistant_archive');
    this.meta = db.collection<Meta>('assistant_meta');
    this.stats = db.collection<MonthStats>('assistant_stats');
  }

  async ensureIndexes(): Promise<void> {
    await this.days.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 });
  }

  /** Archive les jours clos encore absents de l'archive ; rend ceux que ce passage a écrits. */
  async run(now: Date): Promise<string[]> {
    const wanted = candidates(now);
    const known = await this.days.find({ _id: { $in: wanted } }, { projection: { _id: 1 } }).toArray();
    const archived = new Set(known.map((day) => day._id));
    const missing = wanted.filter((day) => !archived.has(day));
    if (missing.length === 0) return [];
    const salt = await this.saltOnce();
    const written: string[] = [];
    for (const day of missing) if (await this.archiveDay(day, salt)) written.push(day);
    return written;
  }

  private async archiveDay(day: string, salt: Uint8Array): Promise<boolean> {
    const from = startOf(day);
    const entries = await this.journal
      .find({ at: { $gte: from, $lt: new Date(from.getTime() + DAY_MS) } })
      .sort({ at: 1 })
      .toArray();
    const lines = entries.map(({ _id, userId, ...rest }) => JSON.stringify({ ...rest, user: pseudonym(salt, userId) }));
    const doc: ArchivedDay = {
      _id: day,
      count: entries.length,
      users: new Set(entries.map((entry) => entry.userId)).size,
      gz: new Binary(gzipSync(lines.join('\n'), { level: 9 })),
      expiresAt: new Date(from.getTime() + ARCHIVE_TTL_DAYS * DAY_MS),
    };
    try {
      await this.days.insertOne(doc);
    } catch (error) {
      if (isDuplicate(error)) return false;
      throw error;
    }
    if (entries.length > 0) await this.stats.updateOne({ _id: day.slice(0, 7) }, { $inc: tally(entries) }, { upsert: true });
    return true;
  }

  /** Le sel, lu une fois par instance ; une lecture ratée sera retentée au passage suivant. */
  private async saltOnce(): Promise<Uint8Array> {
    this.salt ??= this.loadSalt();
    try {
      return await this.salt;
    } catch (error) {
      this.salt = undefined;
      throw error;
    }
  }

  /**
   * Tiré au premier passage, puis toujours le même : un pseudonyme suit un utilisateur d'un jour à l'autre. Deux
   * upserts simultanés sur `_id` ne lèvent pas de doublon : celui qui perd met à jour le document inséré (égalité
   * sur la clé d'un index unique, manuel MongoDB, `db.collection.update()`, « Upsert with Duplicate Values »).
   */
  private async loadSalt(): Promise<Uint8Array> {
    const doc = await this.meta.findOneAndUpdate(
      { _id: 'pseudonym' },
      { $setOnInsert: { salt: new Binary(randomBytes(32)) } },
      { upsert: true, returnDocument: 'after' },
    );
    if (!doc) throw new Error('sel du pseudonyme introuvable');
    return doc.salt.buffer;
  }
}

/** Archive au démarrage puis toutes les six heures, un passage à la fois ; une panne se trace et le suivant reprend. */
export function scheduleArchive(archive: Pick<JournalArchive, 'run'>, logger: ArchiveLogger): () => void {
  let running = false;
  const pass = async (): Promise<void> => {
    if (running) return;
    running = true;
    try {
      const days = await archive.run(new Date());
      if (days.length > 0) logger.log(`journal archivé : ${days.join(', ')}`);
    } catch (error) {
      logger.error(`archive du journal : ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      running = false;
    }
  };
  void pass();
  const timer = setInterval(() => void pass(), ARCHIVE_EVERY_MS);
  timer.unref();
  return () => clearInterval(timer);
}
