import type { JournalEntry } from './journal';

/**
 * Les chiffres du journal de Chopy, gardés sans limite : un document par jour actif (quelques centaines d'octets),
 * sommés à la lecture pour un mois. Chaque jour est **réécrit** en entier, jamais incrémenté : un passage repris après
 * une panne ne compte rien deux fois.
 *
 * Un document `blocked` du journal regroupe les essais refusés d'un compte, pour une raison, dans l'heure (`repeats`) :
 * il pèse ici autant d'essais. `turns` compte donc toutes les demandes reçues, `modelTurns` celles qui ont appelé le
 * modèle ; coût, latence, jetons et commandes ne portent que sur ces dernières (latence moyenne : `latencyMs /
 * modelTurns`).
 */

type Counts = Record<string, number>;

export interface DayStats {
  turns: number;
  modelTurns: number;
  /** Utilisateurs distincts du jour ; sommé sur un mois, un utilisateur actif deux jours compte deux fois. */
  userDays: number;
  conversations: number;
  retries: number;
  costUsd: number;
  latencyMs: number;
  applied: number;
  undone: number;
  /** Les avis posés sous les réponses, par sens (`up`, `down`) : ceux du journal au moment de l'archivage. */
  vote: Counts;
  tokens: Counts;
  result: Counts;
  code: Counts;
  command: Counts;
  lang: Counts;
  app: Counts;
  plan: Counts;
}

export type MonthStats = Partial<DayStats> & { month: string; days: number };

const TOKENS = ['input', 'cacheRead', 'cacheWrite', 'output'] as const;

/** Une valeur sûre comme clé de document Mongo : ni point ni `$`, 64 caractères au plus. */
export const statKey = (value: string): string => value.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 64) || '_';

const weight = (entry: JournalEntry): number => entry.repeats ?? 1;
const sum = (entries: JournalEntry[], value: (entry: JournalEntry) => number): number => entries.reduce((total, entry) => total + value(entry), 0);
const having = (entries: JournalEntry[], field: keyof JournalEntry): number => entries.filter((entry) => entry[field] !== undefined).length;

function count(entries: JournalEntry[], values: (entry: JournalEntry) => (string | undefined)[], by: (entry: JournalEntry) => number = weight): Counts {
  const counts: Counts = {};
  for (const entry of entries) {
    for (const value of values(entry)) if (value !== undefined) counts[statKey(value)] = (counts[statKey(value)] ?? 0) + by(entry);
  }
  return counts;
}

/** Les chiffres d'un jour non vide. */
export function tally(entries: JournalEntry[]): DayStats {
  const model = entries.filter((entry) => entry.result !== 'blocked');
  const tokens: Counts = {};
  for (const token of TOKENS) tokens[token] = sum(model, (entry) => entry.usage?.[token] ?? 0);
  return {
    turns: sum(entries, weight),
    modelTurns: model.length,
    userDays: new Set(entries.map((entry) => entry.userId)).size,
    conversations: new Set(entries.flatMap((entry) => entry.conversationId ?? [])).size,
    retries: having(entries, 'retry'),
    costUsd: sum(model, (entry) => entry.costUsd),
    latencyMs: sum(model, (entry) => entry.latencyMs),
    applied: having(entries, 'appliedAt'),
    undone: having(entries, 'undoneAt'),
    vote: count(entries, (entry) => [entry.vote], () => 1),
    tokens,
    result: count(entries, (entry) => [entry.result]),
    code: count(entries, (entry) => [entry.code]),
    command: count(model, (entry) => entry.commands ?? [], () => 1),
    lang: count(entries, (entry) => [entry.lang]),
    app: count(entries, (entry) => [entry.app]),
    plan: count(entries, (entry) => [entry.plan]),
  };
}

/** Ajoute `source` à `target`, nombres et sous-compteurs, en profondeur. */
function add(target: Record<string, unknown>, source: Record<string, unknown>): void {
  for (const [key, value] of Object.entries(source)) {
    if (typeof value === 'number') target[key] = ((target[key] as number | undefined) ?? 0) + value;
    else if (value && typeof value === 'object') add((target[key] ??= {}) as Record<string, unknown>, value as Record<string, unknown>);
  }
}

/** La somme des jours d'un mois ; `days` compte les jours actifs. */
export function sumDays(month: string, days: (Partial<DayStats> & { _id?: string })[]): MonthStats {
  const total: Record<string, unknown> = {};
  for (const { _id, ...day } of days) add(total, day);
  return { ...total, month, days: days.length };
}
