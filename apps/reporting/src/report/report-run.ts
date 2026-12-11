/**
 * Un lancement du rapport d'un jour : calcul, enregistrement dans
 * `daily_reports`, puis envoi Slack s'il n'a jamais eu lieu. Partagé par le
 * service planifié et la CLI de rejeu (`report-cli.ts`).
 *
 * L'envoi suit le classement de `slack-webhook.ts` : seul `not_sent` (rien
 * n'est parti) rend la réservation et se retente ; un message refusé ou
 * peut-être posté n'est jamais renvoyé, il part en alerte.
 */
import type { FeedAlerts } from '../feed/feed-run';
import type { PostOutcome, SlackMessage } from '../slack/slack-webhook';
import type { PastDay } from './aggregate';
import { computeDayReport, type DayReport, type ReportSources } from './day-report';
import { shiftDay } from './paris-day';
import { CHART_DAYS, renderReport } from './render';
import { context } from './render-format';
import type { ReportStore } from './report-store';

export interface ReportDeps {
  sources: ReportSources;
  store: ReportStore;
  /** `null` : envoi coupé (`REPORT_SLACK`), le jour est enregistré `muted`. */
  post: ((message: SlackMessage) => Promise<PostOutcome>) | null;
  alerts: FeedAlerts;
  /** `[PREPROD] ` hors prod. */
  prefix: string;
}

export type RunResult = 'sent' | 'already_sent' | 'not_sent' | 'rejected' | 'uncertain' | 'muted';

/** Alerte : au plus 20 ids par message, pour rester lisible. */
const MAX_LISTED = 20;

/** « 18/10/2026 ». */
export const dateLabel = (day: string) => day.split('-').reverse().join('/');

export function reportMessage(report: DayReport, prefix: string, history: readonly PastDay[] = []): SlackMessage {
  const label = dateLabel(report.day);
  const { blocks } = renderReport(report.aggregate, { day: report.day, history });
  return {
    text: `${prefix}Rapport du ${label}`,
    // Avec des blocs, Slack affiche les blocs et non `text` : la préprod s'y signale.
    blocks: prefix ? [context(prefix.trim()), ...blocks] : blocks,
  };
}

async function alertComponents(report: DayReport, alerts: FeedAlerts): Promise<void> {
  const label = dateLabel(report.day);
  if (report.unattributed.length > 0) {
    await alerts.raise(
      `report:unattributed:${report.day}`,
      `Rapport du ${label} : ${report.unattributed.length} ligne(s) Stripe HUB sans fait de paiement, comptée(s) en « non reconnu »`,
      report.unattributed.slice(0, MAX_LISTED),
    );
  }
  if (report.ecbRates) {
    alerts.clear('report:ecb');
  } else {
    await alerts.raise('report:ecb', `Rapport du ${label} : taux BCE indisponibles, montants store hors euro non convertis`);
  }
}

async function settle(day: string, outcome: PostOutcome, deps: ReportDeps): Promise<RunResult> {
  const label = dateLabel(day);
  switch (outcome.kind) {
    case 'sent':
      await deps.store.settleSend(day, 'sent');
      return 'sent';
    case 'not_sent':
      await deps.store.releaseSend(day);
      return 'not_sent';
    case 'rejected':
      await deps.store.settleSend(day, 'failed', outcome.detail);
      await deps.alerts.raise(`report:rejected:${day}`, `Rapport du ${label} refusé par Slack, non renvoyé`, [outcome.detail]);
      return 'rejected';
    case 'unknown':
      await deps.store.settleSend(day, 'uncertain', outcome.detail);
      await deps.alerts.raise(`report:uncertain:${day}`, `Rapport du ${label} peut-être non posté, non renvoyé`, [outcome.detail]);
      return 'uncertain';
  }
}

/** Les jours enregistrés avant `day` que lit le rapport : moyenne des 7 jours précédents, graphique. */
function pastDays(store: ReportStore, day: string): Promise<PastDay[]> {
  return store.history(Array.from({ length: CHART_DAYS - 1 }, (_, i) => shiftDay(day, i - (CHART_DAYS - 1))));
}

async function muteDay(day: string, store: ReportStore): Promise<RunResult> {
  if (await store.muteSend(day)) return 'muted';
  return (await store.sendStatus(day)) === 'muted' ? 'muted' : 'already_sent';
}

export async function runReport(deps: ReportDeps, day: string): Promise<RunResult> {
  const report = await computeDayReport(deps.sources, day);
  await deps.store.save(report);
  await alertComponents(report, deps.alerts);
  if (!deps.post) return muteDay(day, deps.store);
  // Tout ce qui peut lever passe avant la réservation : une réservation prise
  // puis abandonnée reste `processing`, et le jour serait classé « peut-être posté ».
  const message = reportMessage(report, deps.prefix, await pastDays(deps.store, day));
  if (!(await deps.store.claimSend(day))) return 'already_sent';
  return settle(day, await deps.post(message), deps);
}
