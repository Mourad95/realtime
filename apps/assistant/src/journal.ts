import type { Collection, Db } from 'mongodb';
import type { AssistantContextData } from './context/context';
import type { Plan } from './store';

/**
 * Le journal des tours de Chopy, de quoi comprendre ce que les utilisateurs demandent et ce que Chopy leur a rendu,
 * pour améliorer les versions suivantes : un document par appel au modèle, et un par demande refusée avant lui
 * (forfait, débit, plafond du mois). La partition n'y entre jamais : seulement sa forme. Gardé 30 jours ici, puis
 * archivé compressé par jour (`archive.ts`).
 */

export const JOURNAL_TTL_S = 30 * 24 * 3600;
/** La réponse rendue, en JSON compact : 2 000 caractères couvrent toute réponse sans notes, et le début d'une écriture. */
export const ANSWER_MAX = 2000;

/**
 * `refusal` : le modèle a refusé (`stop_reason: refusal`), `code` porte sa catégorie. `blocked` : refusée avant le
 * modèle, `code` en dit la raison (`assistant_paused`, `quota_exceeded`, `quota_hour`, `quota_day`, `abuse`).
 */
export type JournalResult = 'commands' | 'refuse' | 'clarify' | 'invalid' | 'refusal' | 'provider_error' | 'blocked';

/** Ce que l'utilisateur avait sous les yeux, sans le contenu : la taille de la partition, ses instruments, sa sélection. */
export interface ScoreShape {
  measures: number;
  /** Le type de chaque partie, dans l'ordre (`piano`, `violin`…). */
  parts: string[];
  selection: { notes: number; measures: number } | null;
  /** Les mesures de notes jointes à la relance qui suit `read_notes`. */
  notesSent: number;
}

export interface JournalEntry {
  at: Date;
  userId: string;
  /** La demande ; ses nouveaux essais gardent le même identifiant. */
  requestId: string;
  /** La conversation du panneau, remise à neuf par « Effacer ». */
  conversationId?: string;
  /** Les échanges précédents envoyés au modèle avec la demande. */
  history: number;
  lang?: string;
  /** L'app de l'éditeur (`pianoconvert`, `scoreconvert`…). */
  app?: string;
  plan: Plan;
  catalogVersion: string;
  model: string;
  shape: ScoreShape;
  usage: { input: number; cacheRead: number; cacheWrite: number; output: number } | null;
  costUsd: number;
  latencyMs: number;
  result: JournalResult;
  /** Le code rendu, la catégorie d'un refus du modèle (`none` sans catégorie), l'erreur du fournisseur, ou la raison du blocage. */
  code?: string;
  /** Le `request_id` d'une erreur du fournisseur : la référence à donner au support d'Anthropic. */
  providerRequestId?: string;
  /** L'empreinte du préfixe mis en cache (`prefixOf`) : les écritures du cache se lisent par empreinte. */
  prefix?: string;
  /** La question libre de `clarify` sur l'ancien catalogue, jamais renvoyée au client. */
  question?: string;
  retry?: string;
  /** Les appels du modèle quand le juge les refuse, bornés : la seule trace de ce qu'il a voulu faire. */
  calls?: string;
  /** Les noms des commandes rendues, entiers : la base des statistiques. */
  commands?: string[];
  /** Les commandes rendues, bornées à `ANSWER_MAX`. */
  answer?: string;
  request: string;
  /** Le front a appliqué la modification (`POST /api/assistant/applied`). */
  appliedAt?: Date;
  /** L'utilisateur l'a annulée par « Annuler » (`POST /api/assistant/undone`). */
  undoneAt?: Date;
}

export function shapeOf({ measureCount, parts, selection, notes }: AssistantContextData): ScoreShape {
  return {
    measures: measureCount,
    parts: parts.map((part) => part.type),
    selection: selection && { notes: selection.notes, measures: selection.toMeasure - selection.fromMeasure + 1 },
    notesSent: notes?.length ?? 0,
  };
}

export const answerOf = (commands: unknown[]): string => JSON.stringify(commands).slice(0, ANSWER_MAX);

export class AssistantJournal {
  private readonly entries: Collection<JournalEntry>;

  constructor(db: Db) {
    this.entries = db.collection<JournalEntry>('assistant_journal');
  }

  async ensureIndexes(): Promise<void> {
    await this.entries.createIndex({ at: 1 }, { expireAfterSeconds: JOURNAL_TTL_S });
    await this.entries.createIndex({ userId: 1, at: -1 });
    await this.entries.createIndex({ userId: 1, requestId: 1, at: -1 });
  }

  async record(entry: JournalEntry): Promise<void> {
    await this.entries.insertOne(entry);
  }

  /** Marque le dernier essai de cette demande qui a rendu des commandes : c'est lui que le front a appliqué ou annulé. */
  async mark(userId: string, requestId: string, field: 'appliedAt' | 'undoneAt', now: Date): Promise<void> {
    await this.entries.findOneAndUpdate({ userId, requestId, result: 'commands' }, { $set: { [field]: now } }, { sort: { at: -1 } });
  }
}
