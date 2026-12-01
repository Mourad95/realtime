/**
 * Les chiffres clés en tête du rapport : le jour, le même jour la semaine
 * précédente, et les 7 derniers jours face aux 7 précédents. Un seul jour est
 * bruité (départs : 6 le 2026-11-23, 24 le 2026-11-30) ; la semaine glissante
 * donne la tendance.
 */
import type { HubAggregate, PastAggregate, PastDay } from './aggregate';
import { NBSP, fmtCount, fmtEur, fmtSigned, shortDay } from './render-format';

type Families = Pick<PastAggregate, 'transcription' | 'learning'>;

/** Abonnés du jour moins désabonnements, toutes familles. */
export const netSubscribers = (hub: Pick<HubAggregate, 'subscriptions'>, t: Families['transcription'], l: Families['learning']) =>
  hub.subscriptions - t.unsubscribes - l.unsubscribes;

interface KeyFigures {
  signups: number;
  subscriptions: number;
  net: number;
  revenueNet: number;
}

const figuresOf = ({ hub, transcription, learning }: PastAggregate): KeyFigures => ({
  signups: hub.signups,
  subscriptions: hub.subscriptions,
  net: netSubscribers(hub, transcription, learning),
  revenueNet: hub.net,
});

const sum = (days: readonly PastAggregate[]): KeyFigures =>
  days.map(figuresOf).reduce(
    (total, f) => ({
      signups: total.signups + f.signups,
      subscriptions: total.subscriptions + f.subscriptions,
      net: total.net + f.net,
      revenueNet: total.revenueNet + f.revenueNet,
    }),
    { signups: 0, subscriptions: 0, net: 0, revenueNet: 0 },
  );

/** « (+4 %) » face à la période précédente ; rien sans base positive. */
function delta(current: number, previous: number): string {
  if (previous <= 0) return '';
  const pct = Math.round(((current - previous) / previous) * 100);
  return ` (${pct > 0 ? '+' : ''}${pct}${NBSP}%)`;
}

const line = (f: KeyFigures) =>
  `*${fmtCount(f.signups)}* inscrits · *${fmtCount(f.subscriptions)}* abonnés · solde *${fmtSigned(f.net)}* · CA net *${fmtEur(f.revenueNet)}*`;

const WEEK = 7;

/** Les 7 jours qui finissent au rapport face aux 7 d'avant, si les 14 sont enregistrés. */
function weekLine(window: readonly PastAggregate[]): string | null {
  if (window.length < 2 * WEEK) return null;
  const previous = sum(window.slice(-2 * WEEK, -WEEK));
  const current = sum(window.slice(-WEEK));
  return (
    `_7 derniers jours : ${fmtCount(current.signups)} inscrits${delta(current.signups, previous.signups)}` +
    ` · ${fmtCount(current.subscriptions)} abonnés${delta(current.subscriptions, previous.subscriptions)}` +
    ` · solde ${fmtSigned(current.net)} (7 j préc. ${fmtSigned(previous.net)})` +
    ` · CA net ${fmtEur(current.revenueNet)}${delta(current.revenueNet, previous.revenueNet)}_`
  );
}

/**
 * `window` : les jours consécutifs qui finissent au jour du rapport (lui
 * compris) ; un trou dans `daily_reports` le raccourcit.
 */
export function headline(agg: PastAggregate, ref: PastDay | null, window: readonly PastAggregate[]): string {
  const lines = [line(figuresOf(agg))];
  if (ref) {
    const past = figuresOf(ref.aggregate);
    lines.push(
      `_${shortDay(ref.day)} : ${fmtCount(past.signups)} · ${fmtCount(past.subscriptions)} · ${fmtSigned(past.net)} · ${fmtEur(past.revenueNet)}_`,
    );
  }
  const week = weekLine(window);
  if (week) lines.push(week);
  return lines.join('\n');
}
