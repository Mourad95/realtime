/**
 * Le rapport du matin en Block Kit : grille des chiffres clés, « À
 * surveiller », tableau « Parcours », tableau « Argent et départs », chacun
 * suivi de son détail, puis le CA des 14 derniers jours et les contrôles.
 * Mise en forme choisie le 2026-12-01 (variante F puis essai I, essais dans
 * un canal privé) ; elle remplace le texte porté de l'Apps Script `slack-report`.
 */
import type { Aggregate, PastAggregate, PastDay } from './aggregate';
import { alertsLine } from './render-alerts';
import { controlLines, journeyDetails, moneyDetails } from './render-details';
import { type Block, type BarChart, context, dayMonth, fields, header, longDay, section } from './render-format';
import { headline } from './render-headline';
import { journeyTable, moneyTable } from './render-tables';
import { shiftDay } from './paris-day';

export interface RenderOptions {
  /** Jour du rapport, AAAA-MM-JJ. */
  day: string;
  dashboardUrl?: string;
  /**
   * Les jours enregistrés dans `daily_reports` parmi les `CHART_DAYS - 1` qui
   * précèdent `day`, triés (`report-run.ts` § `pastDays`) : le même jour la
   * semaine précédente, la moyenne des 7 jours précédents, les 7 jours
   * glissants et le graphique.
   */
  history?: readonly PastDay[];
}

const REF_OFFSET_DAYS = 7;
const MEAN_DAYS = 7;
export const CHART_DAYS = 14;

/** Les jours consécutifs qui finissent à `day`, du plus ancien au plus récent ; s'arrête au premier trou. */
function consecutiveDays(day: string, history: readonly PastDay[], agg: Aggregate): PastAggregate[] {
  const byDay = new Map(history.map((past) => [past.day, past.aggregate]));
  const days: PastAggregate[] = [agg];
  for (let back = 1; back <= history.length; back++) {
    const past = byDay.get(shiftDay(day, -back));
    if (!past) break;
    days.unshift(past);
  }
  return days;
}

/** Le même jour de la semaine précédente, s'il est enregistré. */
function refDay(day: string, history: readonly PastDay[]): PastDay | null {
  const target = shiftDay(day, -REF_OFFSET_DAYS);
  return history.find((past) => past.day === target) ?? null;
}

/** CA encaissé par famille, jour par jour ; rien sous deux jours. */
function revenueChart(days: readonly PastDay[]): Block[] {
  if (days.length < 2) return [];
  const categories = days.map(({ day }) => dayMonth(day));
  const series = (name: string, family: 'transcription' | 'learning') => ({
    name,
    // Déjà arrondi au centime par `aggregate.ts`.
    data: days.map(({ aggregate }, i) => ({ label: categories[i], value: aggregate[family].revenue })),
  });
  const chart: BarChart = {
    type: 'bar',
    series: [series('Transcription', 'transcription'), series('Apprentissage', 'learning')],
    axis_config: { categories, x_label: 'Jour', y_label: 'CA (€)' },
  };
  return [{ type: 'data_visualization', title: `CA par famille, ${days.length} derniers jours (€)`, chart }];
}

const contextOf = (lines: readonly string[]) => (lines.length ? [context(lines.join('\n'))] : []);

/** Les 7 jours qui précèdent le rapport, ou aucun s'il en manque un. */
const previousWeek = (window: readonly PastAggregate[]) =>
  window.length > MEAN_DAYS ? window.slice(-MEAN_DAYS - 1, -1) : [];

export function renderReport(agg: Aggregate, { day, dashboardUrl, history = [] }: RenderOptions): { blocks: Block[] } {
  const window = consecutiveDays(day, history, agg);
  const previous = previousWeek(window);
  const alerts = alertsLine(agg, previous);
  const chartDays = [...history, { day, aggregate: agg }];
  return {
    blocks: [
      header(`🌟 Rapport du ${longDay(day)}`),
      fields(headline(agg, refDay(day, history), window)),
      ...(alerts ? [section(alerts)] : []),
      section('*Parcours*'),
      journeyTable(agg, previous),
      ...contextOf(journeyDetails(agg)),
      section('*Argent et départs*'),
      moneyTable(agg, previous),
      ...contextOf(moneyDetails(agg)),
      ...revenueChart(chartDays),
      ...controlLines(agg, dashboardUrl).map(context),
    ],
  };
}
