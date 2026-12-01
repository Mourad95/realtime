/**
 * « À surveiller » : les indicateurs du Hub qui s'écartent de leur moyenne des
 * 7 jours précédents dans le mauvais sens, une ligne chacun : valeur, moyenne,
 * écart. Seuils choisis par Dimitri le 2026-12-01 : écart d'au moins 50 %, sur
 * une moyenne d'au moins 5 (en dessous, 1 contre 3 alerterait chaque jour).
 * Une hausse de l'encaissé n'y figure plus : sous ⚠️, elle se lisait comme un
 * problème (essai I).
 */
import type { PastAggregate } from './aggregate';
import { NBSP, fmtPctChange, section, type Block } from './render-format';
import { JOURNEY, MONEY, fmtMean, fmtValue, type Row } from './render-tables';

export const ALERT_MIN_GAP = 0.5;
export const ALERT_MIN_MEAN = 5;
export const ALERT_MAX = 3;

interface Alert {
  text: string;
  gap: number;
}

function alertOf(label: string, watch: NonNullable<Row['watch']>, agg: PastAggregate, previous: readonly PastAggregate[]): Alert | null {
  const value = watch.of(agg);
  const mean = previous.reduce((sum, day) => sum + watch.of(day), 0) / previous.length;
  if (mean < ALERT_MIN_MEAN) return null;
  const gap = (value - mean) / mean;
  const worse = watch.worse === 'up' ? gap >= ALERT_MIN_GAP : gap <= -ALERT_MIN_GAP;
  if (!worse) return null;
  const versus = `contre ${fmtMean(watch.kind, mean)} en moyenne (${fmtPctChange(value, mean)})`;
  return { text: `🔴 ${label} : *${fmtValue(watch.kind, value)}* ${versus}`, gap: Math.abs(gap) };
}

/** Les alertes, la plus forte d'abord, `ALERT_MAX` au plus ; `null` sans alerte ou sans les 7 jours précédents. */
export function alertsBlock(agg: PastAggregate, previous: readonly PastAggregate[]): Block | null {
  if (!previous.length) return null;
  const alerts = [...JOURNEY, ...MONEY]
    .flatMap(({ label, watch }) => (watch ? [alertOf(watch.label ?? label, watch, agg, previous)] : []))
    .filter((alert): alert is Alert => alert !== null)
    .sort((a, b) => b.gap - a.gap);
  if (!alerts.length) return null;
  const lines = alerts.slice(0, ALERT_MAX).map(({ text }) => text);
  const rest = alerts.length - lines.length;
  if (rest > 0) lines.push(`_et ${rest}${NBSP}autre${rest > 1 ? 's' : ''}, dans les tableaux_`);
  return section(['⚠️ *À surveiller*', ...lines].join('\n'));
}
