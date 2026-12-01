/**
 * Les deux tableaux du rapport, dans l'ordre du parcours client : d'abord
 * de l'inscription à l'abonnement, puis l'argent et les départs. Colonnes
 * Transcription, Apprentissage, Hub, et la moyenne du Hub sur les 7 jours
 * précédents quand `daily_reports` les a tous : un seul jour de référence est
 * bruité (désabonnements : 6 le 2026-11-23, 24 le 2026-11-30). Au plus 8
 * lignes par tableau : au-delà, Slack sur ordinateur coupe le tableau d'un
 * fondu (essai du 2026-12-01).
 */
import type { PastAggregate } from './aggregate';
import { own } from '../own';
import { DASH, fmtAverage, fmtCount, fmtEur, fmtPct, fmtPer100, fmtSigned, fmtSignedAverage, table, type Block } from './render-format';

/** Valeurs Transcription, Apprentissage, Hub d'une ligne. */
type Values = readonly [string, string, string];
type Num = (agg: PastAggregate) => number;
type Kind = 'count' | 'eur';
/** Le sens où l'indicateur va mal. */
type Direction = 'up' | 'down';

export interface Row {
  label: string;
  values: (agg: PastAggregate) => Values;
  /** La cellule « Moy. 7 j » sur les jours précédents. */
  mean: (days: readonly PastAggregate[]) => string;
  /** Valeur Hub surveillée par `render-alerts.ts`, dans le sens où elle va mal ; `label` : nom dans l'alerte, s'il diffère. */
  watch?: { of: Num; kind: Kind; worse: Direction; label?: string };
}

/** Moyenne sur les jours précédents : cellule « Moy. 7 j », chiffres clés et alertes. */
export const avg = (days: readonly PastAggregate[], of: Num) => days.reduce((total, day) => total + of(day), 0) / days.length;
const total = (days: readonly PastAggregate[], of: Num) => days.reduce((sum, day) => sum + of(day), 0);
export const fmtValue = (kind: Kind, n: number) => (kind === 'eur' ? fmtEur(n) : fmtCount(n));
export const fmtMean = (kind: Kind, n: number) => (kind === 'eur' ? fmtEur(n) : fmtAverage(n));

interface Columns {
  t: Num;
  l: Num;
  /** Par défaut, la somme des familles. */
  hub?: Num;
}

/** Ligne de compteurs ou de montants ; surveillée si `worse` dit dans quel sens elle va mal. */
function numberRow(label: string, kind: Kind, { t, l, hub = (agg) => t(agg) + l(agg) }: Columns, worse?: Direction): Row {
  return {
    label,
    values: (agg) => [fmtValue(kind, t(agg)), fmtValue(kind, l(agg)), fmtValue(kind, hub(agg))],
    mean: (days) => fmtMean(kind, avg(days, hub)),
    ...(worse ? { watch: { of: hub, kind, worse } } : {}),
  };
}

/** Un signal Stripe par famille, Hub = somme ; va mal en hausse. */
const signalRow = (label: string, key: string) =>
  numberRow(
    label,
    'count',
    { t: (agg) => own(agg.transcription.signals, key) ?? 0, l: (agg) => own(agg.learning.signals, key) ?? 0 },
    'up',
  );

/** « 232 (50,1 %) » : part des inscrits du jour ; « — » pour un jour d'avant le compteur. */
const SAME_DAY_ACTIVE: Row = {
  label: 'Activation J0',
  values: ({ sameDayActive: active, hub }) => {
    if (!active) return [DASH, DASH, DASH];
    const cell = (n: number) => `${fmtCount(n)} (${fmtPct(n, hub.signups, 1)})`;
    return [cell(active.transcription), cell(active.learning), cell(active.hub)];
  },
  mean: (days) => {
    if (days.some((day) => !day.sameDayActive)) return DASH;
    const active = (day: PastAggregate) => day.sameDayActive?.hub ?? 0;
    return `${fmtAverage(avg(days, active))} (${fmtPct(total(days, active), total(days, (day) => day.hub.signups), 1)})`;
  },
};

const firstUses: Num = ({ transcription: t, learning: l }) => t.firstUses + l.firstUses.total;

/**
 * Abonnements pour 100 premières utilisations, Hub compris (décisions du
 * 2026-12-01) ; moyenne = sommes rapportées. Deux flux du même jour : les
 * abonnés ne sont pas forcément ceux des premières utilisations, d'où l'absence
 * de « % », qui le ferait lire comme un taux de conversion.
 */
const CONVERSION: Row = {
  label: 'Abonnements / 100 premières utilisations',
  values: ({ transcription: t, learning: l, hub }) => [
    fmtPer100(t.subscriptions, t.firstUses),
    fmtPer100(l.subscriptions.total, l.firstUses.total),
    fmtPer100(hub.subscriptions, t.firstUses + l.firstUses.total),
  ],
  mean: (days) => fmtPer100(total(days, (day) => day.hub.subscriptions), total(days, firstUses)),
};

/** Abonnements du jour moins désabonnements, toutes familles. */
export const net: Num = ({ hub, transcription: t, learning: l }) => hub.subscriptions - t.unsubscribes - l.unsubscribes;

const BALANCE: Row = {
  label: 'Solde d’abonnements',
  values: (agg) => [
    fmtSigned(agg.transcription.subscriptions - agg.transcription.unsubscribes),
    fmtSigned(agg.learning.subscriptions.total - agg.learning.unsubscribes),
    fmtSigned(net(agg)),
  ],
  mean: (days) => fmtSignedAverage(avg(days, net)),
};

/**
 * « 133,81 € (2) » : montant et nombre, le nombre dans le libellé de la ligne ;
 * en toutes lettres, la cellule élargissait le tableau (essai K). Le montant
 * seul pour un jour d'avant le compteur.
 */
const refundCell = (amount: number, count: number | undefined) => (count ? `${fmtEur(amount)} (${count})` : fmtEur(amount));
const hubRefunds: Num = ({ hub }) => hub.refunds;

const REFUNDS: Row = {
  label: 'Remboursements (€ / nb)',
  values: ({ hub, transcription: t, learning: l, refundCount: n }) => [
    refundCell(t.refunds, n?.transcription),
    refundCell(l.refunds, n?.learning),
    refundCell(hub.refunds, n?.hub),
  ],
  mean: (days) => fmtEur(avg(days, hubRefunds)),
  watch: { of: hubRefunds, kind: 'eur', worse: 'up', label: 'Remboursements' },
};

export const JOURNEY: readonly Row[] = [
  {
    label: 'Inscriptions',
    values: ({ hub }) => [DASH, DASH, fmtCount(hub.signups)],
    mean: (days) => fmtAverage(avg(days, (day) => day.hub.signups)),
    watch: { of: ({ hub }) => hub.signups, kind: 'count', worse: 'down' },
  },
  numberRow(
    'Premières utilisations',
    'count',
    { t: ({ transcription: t }) => t.firstUses, l: ({ learning: l }) => l.firstUses.total },
    'down',
  ),
  SAME_DAY_ACTIVE,
  numberRow('Essais démarrés', 'count', { t: ({ transcription: t }) => t.trials.started, l: ({ learning: l }) => l.trials.started }, 'down'),
  // Session Stripe Checkout expirée sans paiement ; « paniers expirés » se confondait avec les relances panier du détail.
  signalRow('Paiements abandonnés', 'checkout_expired'),
  numberRow(
    'Nouveaux abonnements',
    'count',
    { t: ({ transcription: t }) => t.subscriptions, l: ({ learning: l }) => l.subscriptions.total, hub: ({ hub }) => hub.subscriptions },
    'down',
  ),
  CONVERSION,
];

export const MONEY: readonly Row[] = [
  numberRow('Encaissé brut', 'eur', {
    t: ({ transcription: t }) => t.revenue,
    l: ({ learning: l }) => l.revenue,
    hub: ({ hub }) => hub.revenue,
  }),
  REFUNDS,
  // L'encaissé brut n'est pas surveillé : l'encaissé net dit la même chose, remboursements déduits.
  numberRow(
    'Encaissé net',
    'eur',
    { t: ({ transcription: t }) => t.revenue - t.refunds, l: ({ learning: l }) => l.revenue - l.refunds, hub: ({ hub }) => hub.net },
    'down',
  ),
  signalRow('Impayés en relance', 'dunning'),
  numberRow('Intentions de résiliation', 'count', { t: ({ transcription: t }) => t.intentions, l: ({ learning: l }) => l.intentions }, 'up'),
  numberRow('Désabonnements', 'count', { t: ({ transcription: t }) => t.unsubscribes, l: ({ learning: l }) => l.unsubscribes }, 'up'),
  BALANCE,
];

/** `previous` : les 7 jours qui précèdent le rapport, ou vide s'il en manque un. */
function rowsTable(rows: readonly Row[], agg: PastAggregate, previous: readonly PastAggregate[]): Block {
  const withMean = previous.length > 0;
  const head = ['Indicateur', 'Transcription', 'Apprentissage', 'Hub', ...(withMean ? [`Moy. ${previous.length} j`] : [])];
  const body = rows.map((row) => [row.label, ...row.values(agg), ...(withMean ? [row.mean(previous)] : [])]);
  return table([head, ...body]);
}

export const journeyTable = (agg: PastAggregate, previous: readonly PastAggregate[]) => rowsTable(JOURNEY, agg, previous);
export const moneyTable = (agg: PastAggregate, previous: readonly PastAggregate[]) => rowsTable(MONEY, agg, previous);
