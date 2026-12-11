/**
 * Le rapport du matin en Block Kit : grille des chiffres clés, « À
 * surveiller », tableaux « Parcours » et « Encaissements et départs » repliés
 * sous un résumé, chacun avec son détail, puis l'encaissé des 14 derniers
 * jours et les contrôles. Une seule référence de comparaison : la moyenne des 7
 * jours précédents. Mise en forme choisie le 2026-12-01 (variante F, essais I à
 * M1 dans un canal privé) ; elle remplace le texte porté de l'Apps Script.
 */
import type { Aggregate, PastAggregate, PastDay } from './aggregate';
import { alertsBlock } from './render-alerts';
import { controlLines, journeyDetails, moneyDetails } from './render-details';
import { type Block, type BarChart, NBSP, collapsed, context, dayMonth, fields, header, longDay } from './render-format';
import { headline } from './render-headline';
import { journeySummary, journeyTable, moneySummary, moneyTable } from './render-tables';
import { shiftDay } from './paris-day';

export interface RenderOptions {
  /** Jour du rapport, AAAA-MM-JJ. */
  day: string;
  dashboardUrl?: string;
  /**
   * Les jours enregistrés dans `daily_reports` parmi les `CHART_DAYS - 1` qui
   * précèdent `day`, triés (`report-run.ts` § `pastDays`) : la moyenne des 7
   * jours précédents et le graphique.
   */
  history?: readonly PastDay[];
}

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

/** Encaissé brut par famille, jour par jour ; rien sous deux jours. */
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
    axis_config: { categories, x_label: 'Jour', y_label: 'Encaissé brut (€)' },
  };
  return [{ type: 'data_visualization', title: `Encaissé brut par famille, ${days.length} derniers jours (€)`, chart }];
}

const contextOf = (lines: readonly string[]) => (lines.length ? [context(lines.join('\n'))] : []);

/** Les 7 jours qui précèdent le rapport, ou aucun s'il en manque un. */
const previousWeek = (window: readonly PastAggregate[]) =>
  window.length > MEAN_DAYS ? window.slice(-MEAN_DAYS - 1, -1) : [];

/**
 * Un jour absent de `daily_reports` coupe moyenne, écarts et alertes pendant 7
 * jours : le message le dit, sinon le filet tombe en silence (revue de la PR
 * 4000). Rien sans aucun historique, avant le premier rapport enregistré.
 */
function missingDayNote(day: string, window: readonly PastAggregate[], history: readonly PastDay[]): Block[] {
  if (window.length > MEAN_DAYS || !history.length) return [];
  const missing = dayMonth(shiftDay(day, -window.length));
  return [context(`_Moyenne 7${NBSP}j indisponible : aucun rapport enregistré pour le ${missing}._`)];
}

export function renderReport(agg: Aggregate, { day, dashboardUrl, history = [] }: RenderOptions): { blocks: Block[] } {
  const window = consecutiveDays(day, history, agg);
  const previous = previousWeek(window);
  const alerts = alertsBlock(agg, previous);
  const chartDays = [...history, { day, aggregate: agg }];
  return {
    blocks: [
      header(`🌟 Rapport du ${longDay(day)}`),
      fields(headline(agg, previous)),
      ...missingDayNote(day, window, history),
      ...(alerts ? [alerts] : []),
      collapsed('Parcours', journeySummary(agg), [journeyTable(agg, previous), ...contextOf(journeyDetails(agg))]),
      collapsed('Encaissements et départs', moneySummary(agg), [moneyTable(agg, previous), ...contextOf(moneyDetails(agg))]),
      ...revenueChart(chartDays),
      ...controlLines(agg, dashboardUrl).map(context),
    ],
  };
}
