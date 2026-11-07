import { createHmac, randomBytes } from 'node:crypto';
import { promisify } from 'node:util';
import { gunzipSync, gzip } from 'node:zlib';
import { Binary, type Collection, type Db } from 'mongodb';
import { sumDays, tally, type DayStats, type MonthStats } from './archive-stats';
import type { JournalEntry } from './journal';
import { redactEntry } from './redact';

/**
 * L'archive du journal de Chopy : de quoi relire un an de demandes et de réponses pour améliorer les versions
 * suivantes, sans stockage qui gonfle. Chaque jour clos devient un document, ses tours en JSON Lines compressés
 * (gzip 9), l'utilisateur remplacé par un pseudonyme stable (HMAC d'un sel tiré une fois et gardé en base), les
 * e-mails, numéros et liens du texte libre masqués (`redact.ts`) ; le document expire seul au bout d'un an. Chaque
 * jour actif laisse aussi ses chiffres (`archive-stats.ts`), gardés sans limite.
 *
 * Un jour dont le JSON dépasse `PART_BYTES` se découpe en parties : `_id` = le jour pour la première, qui porte
 * `parts` ; `<jour>/<lot>/<n>` pour les suivantes, écrites avant elle. Une partie ne dépasse donc jamais la limite
 * de 16 Mo d'un document BSON (manuel MongoDB, « BSON Document Size »), même incompressible.
 *
 * Un jour s'archive du 29e jour (encore entier dans le journal chaud, gardé 30 jours) à l'avant-veille : la veille
 * peut encore recevoir les marques « appliquée » et « annulée » du front. Plusieurs passages ou instances
 * n'archivent un jour qu'une fois : le premier `insertOne` de la première partie gagne ; le perdant, comme un
 * passage interrompu par une panne, efface les parties de son lot. Les statistiques du jour sont réécrites avant, à l'identique quel que soit le gagnant.
 */

export const ARCHIVE_TTL_DAYS = 365;
export const ARCHIVE_EVERY_MS = 6 * 3600 * 1000;
/** JSON non compressé par partie : 8 Mio, la moitié de la limite d'un document. */
export const PART_BYTES = 8 * 1024 * 1024;
const DAY_MS = 24 * 3600 * 1000;
const OLDEST_DAY = 29;
const NEWEST_DAY = 2;
const gzipAsync = promisify(gzip);

interface ArchivePart {
  /** `AAAA-MM-JJ` (UTC) pour la première partie, `<jour>/<lot>/<n>` pour les suivantes. */
  _id: string;
  day: string;
  /** Tiré par passage : les parties d'un perdant ne se mêlent jamais à celles du gagnant. */
  batch: string;
  part: number;
  /** Un tour par ligne, en JSON, dans l'ordre : `user` remplace `userId`. */
  gz: Binary;
  expiresAt: Date;
  /** Première partie seulement : tours du jour, utilisateurs distincts, nombre de parties. */
  count?: number;
  users?: number;
  parts?: number;
}

interface Meta {
  _id: string;
  salt: Binary;
}

/** Les chiffres d'un jour actif, `_id` = `AAAA-MM-JJ`. */
type StoredDay = DayStats & { _id: string };

/** Un tour archivé : les champs de `JournalEntry` sauf `userId`, dates en ISO, et `user`, le pseudonyme. */
export type ArchivedLine = Record<string, unknown> & { at: string; user: string };

export interface ArchiveLogger {
  log(text: string): void;
  error(text: string): void;
}

const dayOf = (date: Date): string => date.toISOString().slice(0, 10);
const startOf = (day: string): Date => new Date(`${day}T00:00:00Z`);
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

/** Des lignes en lots d'au plus `maxBytes` octets (une ligne plus longue fait un lot à elle seule) ; au moins un lot. */
export function chunk(lines: string[], maxBytes: number): string[][] {
  const chunks: string[][] = [[]];
  let size = 0;
  for (const line of lines) {
    const bytes = Buffer.byteLength(line) + 1;
    if (size + bytes > maxBytes && chunks.at(-1)!.length > 0) {
      chunks.push([]);
      size = 0;
    }
    chunks.at(-1)!.push(line);
    size += bytes;
  }
  return chunks;
}

export class JournalArchive {
  private readonly journal: Collection<JournalEntry>;
  private readonly days: Collection<ArchivePart>;
  private readonly meta: Collection<Meta>;
  private readonly stats: Collection<StoredDay>;
  private salt?: Promise<Uint8Array>;

  constructor(
    db: Db,
    private readonly partBytes = PART_BYTES,
  ) {
    this.journal = db.collection<JournalEntry>('assistant_journal');
    this.days = db.collection<ArchivePart>('assistant_archive');
    this.meta = db.collection<Meta>('assistant_meta');
    this.stats = db.collection<StoredDay>('assistant_stats');
  }

  async ensureIndexes(): Promise<void> {
    await this.days.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 });
    await this.days.createIndex({ day: 1, batch: 1, part: 1 });
  }

  /** Les tours archivés d'un jour, dans l'ordre ; vide pour un jour absent. Lecture d'analyse, hors du chemin des requêtes. */
  async read(day: string): Promise<ArchivedLine[]> {
    const first = await this.days.findOne({ _id: day });
    if (!first) return [];
    const parts = await this.days.find({ day, batch: first.batch }).sort({ part: 1 }).toArray();
    return parts.flatMap((part) => readDay(part.gz));
  }

  /** Les chiffres d'un mois `AAAA-MM`, somme de ses jours actifs. */
  async month(month: string): Promise<MonthStats> {
    const days = await this.stats.find({ _id: { $gte: `${month}-01`, $lt: `${month}-32` } }).toArray();
    return sumDays(month, days);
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
    if (entries.length > 0) await this.stats.replaceOne({ _id: day }, tally(entries), { upsert: true });
    const lines = entries.map(({ _id, userId, ...rest }) => JSON.stringify({ ...redactEntry(rest), user: pseudonym(salt, userId) }));
    const batch = randomBytes(4).toString('hex');
    const expiresAt = new Date(from.getTime() + ARCHIVE_TTL_DAYS * DAY_MS);
    const parts = await Promise.all(chunk(lines, this.partBytes).map(async (part) => new Binary(await gzipAsync(part.join('\n'), { level: 9 }))));
    const users = new Set(entries.map((entry) => entry.userId)).size;
    const first: ArchivePart = { _id: day, day, batch, part: 0, gz: parts[0]!, expiresAt, count: entries.length, users, parts: parts.length };
    try {
      for (const [index, gz] of parts.entries()) {
        if (index > 0) await this.days.insertOne({ _id: `${day}/${batch}/${index}`, day, batch, part: index, gz, expiresAt });
      }
      await this.days.insertOne(first);
      return true;
    } catch (error) {
      // Doublon : une autre instance a archivé le jour. Autre panne : le passage suivant reprend avec un nouveau lot.
      // Dans les deux cas, ce lot s'efface plutôt que d'attendre un an son expiration.
      await this.days.deleteMany({ day, batch });
      if (isDuplicate(error)) return false;
      throw error;
    }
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

/**
 * Archive au démarrage puis toutes les six heures, un passage à la fois ; une panne se trace et le suivant reprend.
 * L'arrêt rendu attend le passage en cours, pour que le client Mongo ne se ferme pas sous lui.
 */
export function scheduleArchive(archive: Pick<JournalArchive, 'run'>, logger: ArchiveLogger): () => Promise<void> {
  let current: Promise<void> | undefined;
  const pass = async (): Promise<void> => {
    try {
      const days = await archive.run(new Date());
      if (days.length > 0) logger.log(`journal archivé : ${days.join(', ')}`);
    } catch (error) {
      logger.error(`archive du journal : ${error instanceof Error ? error.message : String(error)}`);
    }
  };
  const start = (): void => {
    current ??= pass().finally(() => (current = undefined));
  };
  start();
  const timer = setInterval(start, ARCHIVE_EVERY_MS);
  timer.unref();
  return async () => {
    clearInterval(timer);
    await current;
  };
}
