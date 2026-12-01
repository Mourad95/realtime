/**
 * Le rapport du matin en Block Kit : chiffres clés, tableau « Parcours »,
 * tableau « Argent et départs », chacun suivi de son détail, puis le CA des
 * 14 derniers jours et les contrôles. Mise en forme choisie le 2026-12-01
 * (variante F, essais dans un canal privé) ; elle remplace le texte porté de
 * l'Apps Script `slack-report`.
 */
import type { Aggregate, PastDay } from './aggregate';
import { controlLines, journeyDetails, moneyDetails } from './render-details';
import { type Block, type BarChart, context, header, longDay, section } from './render-format';
import { headline, journeyTable, moneyTable } from './render-tables';
import { shiftDay } from './paris-day';

export interface RenderOptions {
  /** Jour du rapport, AAAA-MM-JJ. */
  day: string;
  dashboardUrl?: string;
  /** Jours enregistrés avant `day` dans `daily_reports` : le même jour la semaine précédente, et le graphique. */
  history?: readonly PastDay[];
}

const REF_OFFSET_DAYS = 7;
export const CHART_DAYS = 14;

/** Le même jour de la semaine précédente, s'il est enregistré. */
function refDay(day: string, history: readonly PastDay[]): PastDay | null {
  const target = shiftDay(day, -REF_OFFSET_DAYS);
  return history.find((past) => past.day === target) ?? null;
}

const round2 = (x: number) => Math.round(x * 100) / 100;

/** CA encaissé par famille, jour par jour ; rien sous deux jours. */
function revenueChart(days: readonly PastDay[]): Block[] {
  if (days.length < 2) return [];
  const categories = days.map(({ day }) => `${day.slice(8, 10)}/${day.slice(5, 7)}`);
  const series = (name: string, family: 'transcription' | 'learning') => ({
    name,
    data: days.map(({ aggregate }, i) => ({ label: categories[i], value: round2(aggregate[family].revenue) })),
  });
  const chart: BarChart = {
    type: 'bar',
    series: [series('Transcription', 'transcription'), series('Apprentissage', 'learning')],
    axis_config: { categories, x_label: 'Jour', y_label: 'CA (€)' },
  };
  return [{ type: 'data_visualization', title: `CA par famille, ${days.length} derniers jours (€)`, chart }];
}

const contextOf = (lines: readonly string[]) => (lines.length ? [context(lines.join('\n'))] : []);

export function renderReport(agg: Aggregate, { day, dashboardUrl, history = [] }: RenderOptions): { blocks: Block[] } {
  const past = history.filter((p) => p.day < day);
  const ref = refDay(day, past);
  const chartDays = [...past.slice(-(CHART_DAYS - 1)), { day, aggregate: agg }];
  return {
    blocks: [
      header(`🌟 Rapport du ${longDay(day)}`),
      section(headline(agg, ref)),
      section('*Parcours*'),
      journeyTable(agg, ref),
      ...contextOf(journeyDetails(agg)),
      section('*Argent et départs*'),
      moneyTable(agg, ref),
      ...contextOf(moneyDetails(agg)),
      ...revenueChart(chartDays),
      ...controlLines(agg, dashboardUrl).map(context),
    ],
  };
}
