import type { Collection, Db, UpdateFilter } from 'mongodb';
import type { AssistantContextData } from './context/context';
import type { RollContextData } from './context/roll-context';
import type { Capability } from './pipeline';
import { isDuplicateKey } from './errors';
import type { Plan } from './store';
import { ensureTtlIndex } from './ttl-index';

/**
 * Le journal des tours de Chopy, de quoi comprendre ce que les utilisateurs demandent et ce que Chopy leur a rendu,
 * pour améliorer les versions suivantes : un document par appel au modèle, et un par demande refusée avant lui
 * (forfait, débit, plafond du mois). La partition n'y entre jamais : seulement sa forme. Gardé 30 jours ici, puis
 * archivé compressé par jour (`archive.ts`).
 */

export const JOURNAL_TTL_S = 30 * 24 * 3600;
/** La réponse rendue, en JSON compact : 2 000 caractères couvrent toute réponse sans notes, et le début d'une écriture. */
export const ANSWER_MAX = 2000;

/** 👍 ou 👎 sous une réponse de Chopy. */
export type Vote = 'up' | 'down';

/**
 * `say` : une phrase rendue (l'Analyse), son texte dans `answer`. `invalid` : la sortie rejetée, par le juge (`calls`)
 * ou par le validateur de `say` (`code` : `say_domain`…, le texte dans `answer`). `refusal` : le modèle a refusé
 * (`stop_reason: refusal`), `code` porte sa catégorie. `blocked` : refusée avant le modèle, `code` en dit la raison
 * (`assistant_paused`, `quota_exceeded`, `retries_exhausted`, `quota_hour`, `quota_day`, `abuse`). `reroute` : l'Analyse renvoie vers
 * Modifier (`code` : `edit`), sans compter au forfait ni comme refus. `route` : l'aiguilleur a choisi un profil (`code` :
 * `edit`, `analyze` ou `both`) ; son refus hors sujet s'écrit `refuse`.
 */
export type JournalResult = 'commands' | 'say' | 'refuse' | 'clarify' | 'reroute' | 'route' | 'invalid' | 'refusal' | 'provider_error' | 'blocked';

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
  /**
   * L'adresse du compte, montrée dans le fil Slack (#chopy-messages, demande du 2026-11-12) pour reconnaître
   * l'utilisateur. Jamais écrite : `record` et `recordBlocked` la retirent, le journal et son archive restent sans adresse.
   */
  email?: string;
  /** La demande ; ses nouveaux essais gardent le même identifiant. */
  requestId: string;
  /** La conversation du panneau, remise à neuf par « Effacer ». */
  conversationId?: string;
  /** Le tour aiguillé (`POST /assistant/route`) : l'aiguillage et ses profils partagent cet identifiant. */
  turnId?: string;
  /**
   * Les entrées de la mémoire commune envoyées avec la demande : modifications et réponses mêlées, six au plus, depuis
   * le 2026-11-11 (`memory.ts`). Avant, deux au plus et d'une seule sorte (Édition : modifications ; Analyse : réponses).
   */
  history: number;
  lang?: string;
  /** L'app de l'éditeur (`pianoconvert`, `scoreconvert`…). */
  app?: string;
  plan: Plan;
  /** La capacité du tour (`pipeline.ts`) ; absente, c'est l'Édition (`score.edit`), qui ne l'écrit pas. */
  capability?: Capability;
  catalogVersion: string;
  /** L'empreinte des consignes d'un profil qui n'a pas de catalogue (`fingerprint`) ; l'Édition se date par `catalogVersion` et `prefix`. */
  promptVersion?: string;
  model: string;
  shape: ScoreShape;
  usage: { input: number; cacheRead: number; cacheWrite: number; output: number } | null;
  costUsd: number;
  latencyMs: number;
  result: JournalResult;
  /** Le code rendu, la catégorie d'un refus du modèle (`none` sans catégorie), l'erreur du fournisseur, ou la raison du blocage. */
  code?: string;
  /** Le `request_id` d'une erreur du fournisseur, celle du tour de suite comprise : la référence à donner au support d'Anthropic. */
  providerRequestId?: string;
  /** L'empreinte du préfixe mis en cache (`prefixOf`) : les écritures du cache se lisent par empreinte. */
  prefix?: string;
  /** La question libre de `clarify` sur l'ancien catalogue, jamais renvoyée au client. */
  question?: string;
  retry?: string;
  /** Les appels du modèle quand le juge les refuse, bornés : la seule trace de ce qu'il a voulu faire. */
  calls?: string;
  /** Les appels d'un premier tour qui joignait `refuse` ou `clarify` à d'autres, bornés : il a été renvoyé une fois au modèle. */
  notAlone?: string;
  /** L'échec du fournisseur sur ce tour de suite (statut ou erreur réseau ; `request_id` dans `providerRequestId`) : la réponse reste le premier tour. */
  notAloneError?: string;
  /** Le guide : le code de la question qu'il a posée alors que le carnet y répondait ; le tour a été relancé une fois avec la réponse du carnet (`guide.ts`, `notedAnswers`). */
  notesRetry?: string;
  /** L'échec de cette relance : celui du fournisseur (`request_id` dans `providerRequestId`), ou `deadline` quand le tour n'avait plus le temps d'un essai. La réponse reste la question. */
  notesRetryError?: string;
  /** La part de `costUsd` servie par la clé de secours, toute ou partie d'une demande à deux tours : à rapprocher de l'organisation Console de cette clé. */
  fallbackCostUsd?: number;
  /** Les noms des commandes rendues, entiers : la base des statistiques. */
  commands?: string[];
  /** Les commandes rendues, ou la phrase `say` (rendue ou rejetée), bornées à `ANSWER_MAX`. */
  answer?: string;
  /**
   * Édition seulement : la phrase rejetée par `editSayFault` (`say_code`…), son texte dans `answer` pour un `clarify` ou
   * un `refuse`, dans `say` pour des commandes. Le tour garde son `result` et part sans phrase : le texte tout fait du
   * front la remplace.
   */
  sayRejected?: string;
  /**
   * Édition seulement : la phrase d'une modification (`tell`, spec 2026-11-15-chopy-edition-reflechie §2.2 bis), rendue
   * ou, avec `sayRejected`, rejetée ; `answer` garde les commandes.
   */
  say?: string;
  request: string;
  /** Analyse seulement : la question suit une modification déjà faite (puce « Et ma question », `AFTER_EDIT`). */
  afterEdit?: true;
  /** Édition seulement : l'aiguilleur a lu une modification et une question (`both`), l'Édition a reçu <mixed>. */
  mixed?: true;
  /** Le front a appliqué la modification (`POST /api/assistant/applied`). */
  appliedAt?: Date;
  /** L'utilisateur l'a annulée par « Annuler » (`POST /api/assistant/undone`). */
  undoneAt?: Date;
  /** L'avis de l'utilisateur sur la réponse, par les pouces sous elle (`POST /api/assistant/feedback`) ; retiré s'il le reprend. */
  vote?: Vote;
  /** L'heure du dernier geste sur l'avis, posé ou retiré : un tour sans `vote` mais avec `votedAt` a été noté puis dénoté. */
  votedAt?: Date;
  /** Refus avant le modèle seulement : l'heure UTC (`AAAA-MM-JJTHH`) du document, qui regroupe les refus de même raison. */
  hour?: string;
  /** Refus avant le modèle seulement : les demandes refusées dans l'heure pour cette raison, la première comprise. */
  repeats?: number;
}

export function shapeOf({ measureCount, parts, selection, notes }: AssistantContextData): ScoreShape {
  return {
    measures: measureCount,
    parts: parts.map((part) => part.type),
    selection: selection && { notes: selection.notes, measures: selection.toMeasure - selection.fromMeasure + 1 },
    notesSent: notes?.length ?? 0,
  };
}

/** La forme du roll dans les mêmes champs : mesures, instruments des pistes (`drums`, `gm-<programme>`), sélection. */
export function rollShapeOf({ bars, tracks, selection, notes }: RollContextData): ScoreShape {
  return {
    measures: bars,
    parts: tracks.map((track) => track.instrument),
    selection: selection && { notes: selection.notes, measures: selection.toBar - selection.fromBar + 1 },
    notesSent: notes?.length ?? 0,
  };
}

export const answerOf = (commands: unknown[]): string => JSON.stringify(commands).slice(0, ANSWER_MAX);

/** Le document écrit : l'adresse du compte n'appartient qu'au fil Slack (`JournalEntry.email`), seul point qui la retire. */
const stored = ({ email: _email, ...kept }: JournalEntry): Omit<JournalEntry, 'email'> => kept;

export class AssistantJournal {
  private readonly entries: Collection<JournalEntry>;

  constructor(db: Db) {
    this.entries = db.collection<JournalEntry>('assistant_journal');
  }

  async ensureIndexes(): Promise<void> {
    await ensureTtlIndex(this.entries, { at: 1 }, JOURNAL_TTL_S);
    await this.entries.createIndex({ userId: 1, at: -1 });
    await this.entries.createIndex({ userId: 1, requestId: 1, at: -1 });
    await this.entries.createIndex({ userId: 1, code: 1, hour: 1 }, { unique: true, partialFilterExpression: { hour: { $exists: true } } });
  }

  async record(entry: JournalEntry): Promise<void> {
    await this.entries.insertOne(stored(entry));
  }

  /**
   * Un refus avant le modèle, borné : un document par compte, raison et heure UTC, qui garde la première demande et
   * compte les suivantes. Un script qui insiste sur un compte bloqué ou à court de forfait n'écrit pas plus de cinq
   * documents par heure (une raison chacun). Deux upserts simultanés ne créent pas de doublon : celui qui perd met à
   * jour le document inséré (index unique, manuel MongoDB, `db.collection.update()`, « Upsert with Duplicate Values »).
   */
  async recordBlocked(entry: JournalEntry): Promise<void> {
    const { userId, code, ...rest } = stored(entry);
    const key = { userId, code, hour: entry.at.toISOString().slice(0, 13) };
    try {
      await this.entries.updateOne(key, { $setOnInsert: rest, $inc: { repeats: 1 } }, { upsert: true });
    } catch (error) {
      // Deux refus simultanés : l'upsert perdant bute sur l'index unique ; le document existe, il ne reste qu'à compter.
      if (!isDuplicateKey(error)) throw error;
      await this.entries.updateOne(key, { $inc: { repeats: 1 } });
    }
  }

  /** Purge du compte supprimé : toutes ses lignes, refus avant le modèle compris (index `{ userId, at }`). */
  async erase(userId: string): Promise<number> {
    return (await this.entries.deleteMany({ userId })).deletedCount;
  }

  /** Marque le dernier essai de cette demande qui a rendu des commandes : c'est lui que le front a appliqué ou annulé. */
  async mark(userId: string, requestId: string, field: 'appliedAt' | 'undoneAt', now: Date): Promise<void> {
    await this.entries.findOneAndUpdate({ userId, requestId, result: 'commands' }, { $set: { [field]: now } }, { sort: { at: -1 } });
  }

  /**
   * Parmi ces demandes, celles dont le front a déjà signalé l'annulation (`undoneAt` sur un essai qui a rendu des
   * commandes). L'historique s'en sert quand ce signal a devancé l'écriture de l'échange. Lu par l'index
   * `{ userId, requestId, at }`.
   */
  async undoneAmong(userId: string, requestIds: string[]): Promise<string[]> {
    if (!requestIds.length) return [];
    const found = await this.entries
      .find({ userId, requestId: { $in: requestIds }, result: 'commands', undoneAt: { $exists: true } }, { projection: { requestId: 1 } })
      .toArray();
    return [...new Set(found.map(({ requestId }) => requestId))];
  }

  /**
   * L'avis de l'utilisateur sur sa demande : posé sur son dernier essai qui a appelé le modèle (un refus avant lui n'a
   * pas de réponse à juger), retiré par `null` en gardant l'heure du retrait. Rend `false` quand aucun tour ne correspond.
   */
  async vote(userId: string, requestId: string, vote: Vote | null, now: Date): Promise<boolean> {
    const update: UpdateFilter<JournalEntry> = vote ? { $set: { vote, votedAt: now } } : { $unset: { vote: true }, $set: { votedAt: now } };
    const found = await this.entries.findOneAndUpdate({ userId, requestId, result: { $ne: 'blocked' } }, update, { sort: { at: -1 } });
    return found !== null;
  }
}
