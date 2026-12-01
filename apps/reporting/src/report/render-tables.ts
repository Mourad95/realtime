/**
 * Les deux tableaux du rapport, dans l'ordre du parcours client : d'abord
 * de l'inscription à l'abonnement, puis l'argent et les départs. Colonnes
 * Transcription, Apprentissage, Hub, et le Hub du même jour de la semaine
 * précédente quand `daily_reports` l'a. Au plus 8 lignes par tableau : au-delà,
 * Slack sur ordinateur coupe le tableau d'un fondu (essai du 2026-12-01).
 */
import type { PastAggregate, PastDay } from './aggregate';
import { DASH, fmtCount, fmtEur, fmtPct, shortDay, table, type Block } from './render-format';

/** Valeurs Transcription, Apprentissage, Hub d'une ligne. */
type Values = readonly [string, string, string];
type Row = { label: string; values: (agg: PastAggregate) => Values };

const counts = (t: number, l: number, hub = t + l): Values => [fmtCount(t), fmtCount(l), fmtCount(hub)];
const signal = (agg: PastAggregate, key: string) => ({
  t: agg.transcription.signals[key] ?? 0,
  l: agg.learning.signals[key] ?? 0,
});

/** « 232 (50,1 %) » : part des inscrits du jour. */
function sameDayActive({ sameDayActive: active, hub }: PastAggregate): Values {
  if (!active) return [DASH, DASH, DASH];
  const cell = (n: number) => `${fmtCount(n)} (${fmtPct(n, hub.signups, 1)})`;
  return [cell(active.transcription), cell(active.learning), cell(active.hub)];
}

/** Abonnés / premières utilisations, Hub compris (décision du 2026-12-01). */
function conversion({ transcription: t, learning: l, hub }: PastAggregate): Values {
  const firstUses = t.firstUses + l.firstUses.total;
  return [
    fmtPct(t.subscriptions, t.firstUses),
    fmtPct(l.subscriptions.total, l.firstUses.total),
    fmtPct(hub.subscriptions, firstUses),
  ];
}

const JOURNEY: readonly Row[] = [
  { label: 'Inscrits', values: ({ hub }) => [DASH, DASH, fmtCount(hub.signups)] },
  { label: 'Premières utilisations', values: ({ transcription: t, learning: l }) => counts(t.firstUses, l.firstUses.total) },
  { label: 'Inscrits actifs le jour même', values: sameDayActive },
  { label: 'Essais démarrés', values: ({ transcription: t, learning: l }) => counts(t.trials.started, l.trials.started) },
  {
    label: 'Checkouts expirés',
    values: (agg) => {
      const { t, l } = signal(agg, 'checkout_expired');
      return counts(t, l);
    },
  },
  {
    label: 'Abonnés',
    values: ({ transcription: t, learning: l, hub }) => counts(t.subscriptions, l.subscriptions.total, hub.subscriptions),
  },
  { label: 'Abonnés / 1res utilisations', values: conversion },
];

const MONEY: readonly Row[] = [
  { label: 'CA', values: ({ transcription: t, learning: l, hub }) => [fmtEur(t.revenue), fmtEur(l.revenue), fmtEur(hub.revenue)] },
  {
    label: 'Remboursements',
    values: ({ transcription: t, learning: l, hub }) => [fmtEur(t.refunds), fmtEur(l.refunds), fmtEur(hub.refunds)],
  },
  {
    label: 'CA net',
    values: ({ transcription: t, learning: l, hub }) => [fmtEur(t.revenue - t.refunds), fmtEur(l.revenue - l.refunds), fmtEur(hub.net)],
  },
  {
    label: 'Impayés en relance',
    values: (agg) => {
      const { t, l } = signal(agg, 'dunning');
      return counts(t, l);
    },
  },
  { label: 'Intentions de résiliation', values: ({ transcription: t, learning: l }) => counts(t.intentions, l.intentions) },
  { label: 'Désabonnements', values: ({ transcription: t, learning: l }) => counts(t.unsubscribes, l.unsubscribes) },
];

function rowsTable(rows: readonly Row[], agg: PastAggregate, ref: PastDay | null): Block {
  const head = ['Indicateur', 'Transcription', 'Apprentissage', 'Hub', ...(ref ? [shortDay(ref.day)] : [])];
  const body = rows.map(({ label, values }) => [label, ...values(agg), ...(ref ? [values(ref.aggregate)[2]] : [])]);
  return table([head, ...body]);
}

export const journeyTable = (agg: PastAggregate, ref: PastDay | null) => rowsTable(JOURNEY, agg, ref);
export const moneyTable = (agg: PastAggregate, ref: PastDay | null) => rowsTable(MONEY, agg, ref);

/** Les trois chiffres du jour, et ceux du même jour la semaine précédente. */
export function headline({ hub }: PastAggregate, ref: PastDay | null): string {
  const today = `*${fmtCount(hub.signups)}* inscrits · *${fmtCount(hub.subscriptions)}* abonnés · CA net *${fmtEur(hub.net)}*`;
  if (!ref) return today;
  const past = ref.aggregate.hub;
  return `${today}\n_${shortDay(ref.day)} : ${fmtCount(past.signups)} · ${fmtCount(past.subscriptions)} · ${fmtEur(past.net)}_`;
}
