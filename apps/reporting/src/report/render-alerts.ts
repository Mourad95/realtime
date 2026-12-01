/**
 * « À surveiller » : les indicateurs du Hub qui s'écartent de leur moyenne
 * des 7 jours précédents. Seuils choisis par Dimitri le 2026-12-01 : écart
 * d'au moins 50 %, sur une moyenne d'au moins 5 (en dessous, 1 contre 3
 * alerterait chaque jour).
 */
import type { PastAggregate } from './aggregate';
import { NBSP } from './render-format';
import { JOURNEY, MONEY, fmtMean, fmtValue, type Row } from './render-tables';

export const ALERT_MIN_GAP = 0.5;
export const ALERT_MIN_MEAN = 5;

interface Alert {
  text: string;
  gap: number;
}

function alertOf(label: string, watch: NonNullable<Row['watch']>, agg: PastAggregate, previous: readonly PastAggregate[]): Alert | null {
  const value = watch.of(agg);
  const mean = previous.reduce((sum, day) => sum + watch.of(day), 0) / previous.length;
  if (mean < ALERT_MIN_MEAN) return null;
  const gap = (value - mean) / mean;
  if (Math.abs(gap) < ALERT_MIN_GAP) return null;
  const pct = `${gap > 0 ? '+' : ''}${Math.round(gap * 100)}${NBSP}%`;
  return {
    text: `${label} *${fmtValue(watch.kind, value)}* (moy. 7${NBSP}j ${fmtMean(watch.kind, mean)}, ${pct})`,
    gap: Math.abs(gap),
  };
}

/** La ligne d'alerte, la plus forte d'abord ; `null` sans écart ou sans les 7 jours précédents. */
export function alertsLine(agg: PastAggregate, previous: readonly PastAggregate[]): string | null {
  if (!previous.length) return null;
  const alerts = [...JOURNEY, ...MONEY]
    .flatMap(({ label, watch }) => (watch ? [alertOf(label, watch, agg, previous)] : []))
    .filter((alert): alert is Alert => alert !== null)
    .sort((a, b) => b.gap - a.gap);
  return alerts.length ? `⚠️ *À surveiller* : ${alerts.map((alert) => alert.text).join(' · ')}` : null;
}
