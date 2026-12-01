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
import { DASH, fmtAverage, fmtCount, fmtEur, fmtPct, fmtSigned, table, type Block } from './render-format';
import { netSubscribers } from './render-headline';

/** Valeurs Transcription, Apprentissage, Hub d'une ligne. */
type Values = readonly [string, string, string];
type Num = (agg: PastAggregate) => number;
export type Kind = 'count' | 'eur';

export interface Row {
  label: string;
  values: (agg: PastAggregate) => Values;
  /** La cellule « Moy. 7 j » sur les jours précédents. */
  mean: (days: readonly PastAggregate[]) => string;
  /** Valeur Hub surveillée par `render-alerts.ts`. */
  watch?: { of: Num; kind: Kind };
}

const avg = (days: readonly PastAggregate[], of: Num) => days.reduce((total, day) => total + of(day), 0) / days.length;
const total = (days: readonly PastAggregate[], of: Num) => days.reduce((sum, day) => sum + of(day), 0);
export const fmtValue = (kind: Kind, n: number) => (kind === 'eur' ? fmtEur(n) : fmtCount(n));
export const fmtMean = (kind: Kind, n: number) => (kind === 'eur' ? fmtEur(n) : fmtAverage(n));

interface Columns {
  t: Num;
  l: Num;
  /** Par défaut, la somme des familles. */
  hub?: Num;
}

/** Ligne de compteurs ou de montants. */
function numberRow(label: string, kind: Kind, { t, l, hub = (agg) => t(agg) + l(agg) }: Columns): Row {
  return {
    label,
    values: (agg) => [fmtValue(kind, t(agg)), fmtValue(kind, l(agg)), fmtValue(kind, hub(agg))],
    mean: (days) => fmtMean(kind, avg(days, hub)),
    watch: { of: hub, kind },
  };
}

/** Un signal Stripe par famille, Hub = somme. */
const signalRow = (label: string, key: string) =>
  numberRow(label, 'count', {
    t: (agg) => own(agg.transcription.signals, key) ?? 0,
    l: (agg) => own(agg.learning.signals, key) ?? 0,
  });

/** « 232 (50,1 %) » : part des inscrits du jour ; « — » pour un jour d'avant le compteur. */
const SAME_DAY_ACTIVE: Row = {
  label: 'Inscrits actifs le jour même',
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

/** Abonnés / premières utilisations, Hub compris (décision du 2026-12-01) ; moyenne = sommes rapportées. */
const CONVERSION: Row = {
  label: 'Abonnés / 1res utilisations',
  values: ({ transcription: t, learning: l, hub }) => [
    fmtPct(t.subscriptions, t.firstUses),
    fmtPct(l.subscriptions.total, l.firstUses.total),
    fmtPct(hub.subscriptions, t.firstUses + l.firstUses.total),
  ],
  mean: (days) => fmtPct(total(days, (day) => day.hub.subscriptions), total(days, firstUses)),
};

const net: Num = ({ hub, transcription: t, learning: l }) => netSubscribers(hub, t, l);

const BALANCE: Row = {
  label: 'Solde abonnés',
  values: (agg) => [
    fmtSigned(agg.transcription.subscriptions - agg.transcription.unsubscribes),
    fmtSigned(agg.learning.subscriptions.total - agg.learning.unsubscribes),
    fmtSigned(net(agg)),
  ],
  mean: (days) => {
    const mean = avg(days, net);
    return `${mean > 0 ? '+' : ''}${fmtAverage(mean)}`;
  },
};

export const JOURNEY: readonly Row[] = [
  {
    label: 'Inscrits',
    values: ({ hub }) => [DASH, DASH, fmtCount(hub.signups)],
    mean: (days) => fmtAverage(avg(days, (day) => day.hub.signups)),
    watch: { of: ({ hub }) => hub.signups, kind: 'count' },
  },
  numberRow('Premières utilisations', 'count', { t: ({ transcription: t }) => t.firstUses, l: ({ learning: l }) => l.firstUses.total }),
  SAME_DAY_ACTIVE,
  numberRow('Essais démarrés', 'count', { t: ({ transcription: t }) => t.trials.started, l: ({ learning: l }) => l.trials.started }),
  signalRow('Checkouts expirés', 'checkout_expired'),
  numberRow('Abonnés', 'count', {
    t: ({ transcription: t }) => t.subscriptions,
    l: ({ learning: l }) => l.subscriptions.total,
    hub: ({ hub }) => hub.subscriptions,
  }),
  CONVERSION,
];

export const MONEY: readonly Row[] = [
  numberRow('CA', 'eur', { t: ({ transcription: t }) => t.revenue, l: ({ learning: l }) => l.revenue, hub: ({ hub }) => hub.revenue }),
  numberRow('Remboursements', 'eur', {
    t: ({ transcription: t }) => t.refunds,
    l: ({ learning: l }) => l.refunds,
    hub: ({ hub }) => hub.refunds,
  }),
  numberRow('CA net', 'eur', {
    t: ({ transcription: t }) => t.revenue - t.refunds,
    l: ({ learning: l }) => l.revenue - l.refunds,
    hub: ({ hub }) => hub.net,
  }),
  signalRow('Impayés en relance', 'dunning'),
  numberRow('Intentions de résiliation', 'count', { t: ({ transcription: t }) => t.intentions, l: ({ learning: l }) => l.intentions }),
  numberRow('Désabonnements', 'count', { t: ({ transcription: t }) => t.unsubscribes, l: ({ learning: l }) => l.unsubscribes }),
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
