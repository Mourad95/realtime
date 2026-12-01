/**
 * Les chiffres clés en tête du rapport, une case par chiffre (Slack les range
 * sur deux colonnes) : la valeur du jour, l'écart au même jour la semaine
 * précédente, et les 7 derniers jours face aux 7 précédents. Grille choisie le
 * 2026-12-01 (essai I) : la ligne en italique de l'essai H alignait des
 * nombres sans libellé.
 */
import type { HubAggregate, PastAggregate, PastDay } from './aggregate';
import { NBSP, fmtCount, fmtEur, fmtSigned, shortDay } from './render-format';

type Families = Pick<PastAggregate, 'transcription' | 'learning'>;

/** Abonnés du jour moins désabonnements, toutes familles. */
export const netSubscribers = (hub: Pick<HubAggregate, 'subscriptions'>, t: Families['transcription'], l: Families['learning']) =>
  hub.subscriptions - t.unsubscribes - l.unsubscribes;

interface Figure {
  label: string;
  of: (agg: PastAggregate) => number;
  fmt: (n: number) => string;
  /** Un solde se compare en valeur, pas en % : sa base change de signe. */
  signed?: true;
}

const FIGURES: readonly Figure[] = [
  { label: 'Inscrits', of: ({ hub }) => hub.signups, fmt: fmtCount },
  { label: 'Abonnés', of: ({ hub }) => hub.subscriptions, fmt: fmtCount },
  {
    label: 'Solde abonnés',
    of: ({ hub, transcription: t, learning: l }) => netSubscribers(hub, t, l),
    fmt: fmtSigned,
    signed: true,
  },
  { label: 'CA net', of: ({ hub }) => hub.net, fmt: fmtEur },
];

/** « +4 % » face à la période précédente ; `null` sans base positive. */
function pctChange(current: number, previous: number): string | null {
  if (previous <= 0) return null;
  const pct = Math.round(((current - previous) / previous) * 100);
  return `${pct > 0 ? '+' : ''}${pct}${NBSP}%`;
}

const arrow = (current: number, previous: number) => (current > previous ? '↗' : current < previous ? '↘' : '→');
const dot = (n: number) => (n > 0 ? '🟢 ' : n < 0 ? '🔴 ' : '');

/** « ↘ -10 % vs lun. 23/11 », ou « (lun. 23/11 : +9) » pour un solde. */
function versusRef(figure: Figure, value: number, ref: PastDay): string | null {
  const past = figure.of(ref.aggregate);
  if (figure.signed) return `(${shortDay(ref.day)} : ${figure.fmt(past)})`;
  const pct = pctChange(value, past);
  return pct ? `${arrow(value, past)} ${pct} vs ${shortDay(ref.day)}` : null;
}

const WEEK = 7;
const sum = (days: readonly PastAggregate[], of: Figure['of']) => days.reduce((total, day) => total + of(day), 0);

/** « 7 j : 3 529 (-2 %) », ou « 7 j : -16 (préc. -9) » pour un solde ; seulement sur 14 jours consécutifs. */
function versusWeek(figure: Figure, window: readonly PastAggregate[]): string | null {
  if (window.length < 2 * WEEK) return null;
  const current = sum(window.slice(-WEEK), figure.of);
  const previous = sum(window.slice(-2 * WEEK, -WEEK), figure.of);
  const tail = figure.signed ? `préc. ${figure.fmt(previous)}` : pctChange(current, previous);
  return `_7${NBSP}j : ${figure.fmt(current)}${tail ? ` (${tail})` : ''}_`;
}

function cell(figure: Figure, agg: PastAggregate, ref: PastDay | null, window: readonly PastAggregate[]): string {
  const value = figure.of(agg);
  const head = `${figure.signed ? dot(value) : ''}*${figure.fmt(value)}*`;
  const versus = ref ? versusRef(figure, value, ref) : null;
  const week = versusWeek(figure, window);
  return [`*${figure.label}*`, versus ? `${head}  ${versus}` : head, ...(week ? [week] : [])].join('\n');
}

/**
 * Les quatre cases. `window` : les jours consécutifs qui finissent au jour du
 * rapport (lui compris) ; un trou dans `daily_reports` le raccourcit.
 */
export const headline = (agg: PastAggregate, ref: PastDay | null, window: readonly PastAggregate[]): string[] =>
  FIGURES.map((figure) => cell(figure, agg, ref, window));
