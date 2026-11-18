import type { Collection, Db } from 'mongodb';
import { CONVERSATION_TTL_S } from './conversations';
import { ASK_VOCAB, ROUTE_APPS, type Difficulty, type RouteApp, type RouteMode } from './guide/context';
import { ensureTtlIndex } from './ttl-index';

/**
 * Le carnet de Chopy (spec front 2026-11-18-chopy-guide-hub §5.6, décision D9) : un document par compte, sous son id,
 * qui garde d'une page ou d'une visite à l'autre ce qui sert à aiguiller. Le besoin déclaré (app de l'instrument joué,
 * contenu habituel de l'audio, format voulu), la dernière route conseillée et la dernière offre proposée, avec leur date.
 * Aucun texte libre : ni question, ni réponse, ni titre. Le code seul l'écrit, depuis des valeurs fermées qu'il a
 * validées ; le modèle n'écrit jamais dans le stockage.
 *
 * Mêmes bornes que l'historique des conversations : expiration 30 jours après la dernière écriture (décision de Joris du
 * 2026-11-11, `conversations.ts`), suppression par la purge du compte (`erase.ts`).
 */

export const NOTES_TTL_S = CONVERSATION_TTL_S;
const DAY_MS = 24 * 3600 * 1000;

export const NEED_FORMATS = ASK_VOCAB.format;
export const NEED_CONTENTS = ASK_VOCAB.content;
export const NOTED_OFFERS = ['solo', 'galaxy', 'universe'] as const;
export type NotedOffer = (typeof NOTED_OFFERS)[number];

/** Le besoin déclaré, en valeurs fermées ; une valeur absente n'a pas été dite. */
export interface Need {
  app?: RouteApp;
  content?: (typeof NEED_CONTENTS)[number];
  format?: (typeof NEED_FORMATS)[number];
}

export interface NotedRoute {
  app: RouteApp;
  mode: RouteMode;
  difficulty?: Difficulty;
}

export interface StoredNotes {
  _id: string;
  need?: Need;
  lastRoute?: NotedRoute & { at: Date };
  lastOffer?: { plan: NotedOffer; at: Date };
  updatedAt: Date;
}

export type Notes = Omit<StoredNotes, '_id'>;

/** Ce qu'un tour du guide apporte au carnet : le besoin dit, la route conseillée, l'offre proposée. */
export interface NoteWrite {
  need: Need;
  route?: NotedRoute;
  offer?: NotedOffer;
}

/** Ce que le guide lit du carnet : les dates deviennent un âge en jours, le modèle ne connaît pas la date du jour. */
export interface NotesDigest {
  need: Need;
  lastRoute?: NotedRoute & { daysAgo: number };
  lastOffer?: { plan: NotedOffer; daysAgo: number };
}

const daysBetween = (at: Date, now: Date) => Math.max(0, Math.floor((now.getTime() - at.getTime()) / DAY_MS));

export function digestOf(notes: Notes | null, now: Date): NotesDigest | null {
  if (!notes) return null;
  const { need = {}, lastRoute, lastOffer } = notes;
  const digest: NotesDigest = {
    need,
    ...(lastRoute ? { lastRoute: { app: lastRoute.app, mode: lastRoute.mode, ...(lastRoute.difficulty ? { difficulty: lastRoute.difficulty } : {}), daysAgo: daysBetween(lastRoute.at, now) } } : {}),
    ...(lastOffer ? { lastOffer: { plan: lastOffer.plan, daysAgo: daysBetween(lastOffer.at, now) } } : {}),
  };
  return Object.keys(digest.need).length || digest.lastRoute || digest.lastOffer ? digest : null;
}

export const isEmptyNote = ({ need, route, offer }: NoteWrite) => !route && !offer && Object.keys(need).length === 0;

/** Le besoin en champs pointés : une valeur dite remplace la précédente, une valeur tue garde celle du carnet. */
const needFields = (need: Need) => Object.fromEntries(Object.entries(need).map(([key, value]) => [`need.${key}`, value]));

export class AssistantNotes {
  private readonly notes: Collection<StoredNotes>;

  constructor(db: Db) {
    this.notes = db.collection<StoredNotes>('assistant_notes');
  }

  async ensureIndexes(): Promise<void> {
    await ensureTtlIndex(this.notes, { updatedAt: 1 }, NOTES_TTL_S);
  }

  /** Le carnet du compte, `null` s'il n'en a pas. Le moniteur TTL passe toutes les 60 s : un carnet échu ne se lit plus d'ici là. */
  async read(userId: string, now: Date): Promise<Notes | null> {
    const since = new Date(now.getTime() - NOTES_TTL_S * 1000);
    return this.notes.findOne({ _id: userId, updatedAt: { $gt: since } }, { projection: { _id: 0 } });
  }

  /**
   * Un tour sans rien de neuf ne crée pas de carnet, mais repousse l'expiration de celui qui existe : comme une conversation,
   * le carnet vit 30 jours après la dernière visite, pas après la dernière nouveauté.
   */
  async record(userId: string, write: NoteWrite, now: Date): Promise<void> {
    if (isEmptyNote(write)) {
      await this.notes.updateOne({ _id: userId }, { $set: { updatedAt: now } });
      return;
    }
    const $set = {
      ...needFields(write.need),
      ...(write.route ? { lastRoute: { ...write.route, at: now } } : {}),
      ...(write.offer ? { lastOffer: { plan: write.offer, at: now } } : {}),
      updatedAt: now,
    };
    await this.notes.updateOne({ _id: userId }, { $set }, { upsert: true });
  }

  async erase(userId: string): Promise<number> {
    return (await this.notes.deleteOne({ _id: userId })).deletedCount;
  }
}

export const isRouteApp = (value: string): value is RouteApp => (ROUTE_APPS as readonly string[]).includes(value);
