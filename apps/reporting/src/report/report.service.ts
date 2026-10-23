import type { OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { parisDayOf, parisTime, shiftDay } from './paris-day';
import { dateLabel, runReport, type ReportDeps } from './report-run';

/** Heure de Paris du rapport de la veille, comme l'Apps Script (07–08 h). */
export const REPORT_HOUR = 7;
export const RETRY_MS = 10 * 60_000;

export interface ReportLog {
  error(message: string): void;
  warn(message: string): void;
}

/**
 * Le rapport du matin. Chaque jour à 7 h de Paris, celui de la veille ; au
 * démarrage après 7 h, celui de la veille s'il n'est pas parti (rattrapage).
 * Un échec se retente toutes les dix minutes jusqu'à la fin du jour, avec une
 * alerte par heure (`Alerter`) : la première à 7 h, la suivante à 8 h, quand
 * l'équipe a fini de lire. Les jours plus anciens se rejouent par la CLI.
 */
export class ReportService implements OnApplicationBootstrap, OnModuleDestroy {
  private stopped = false;
  private timer: NodeJS.Timeout | undefined;
  private current: Promise<void> = Promise.resolve();

  constructor(
    private readonly deps: ReportDeps & { now: () => Date },
    private readonly log: ReportLog,
  ) {}

  onApplicationBootstrap(): void {
    if (!this.deps.post) {
      this.log.warn('rapport du matin sans envoi Slack (REPORT_SLACK=false, ou absent hors prod) : chaque jour est réglé `muted`');
    }
    this.schedule(0);
  }

  async onModuleDestroy(): Promise<void> {
    this.stopped = true;
    clearTimeout(this.timer);
    await this.current;
  }

  private schedule(delayMs: number): void {
    if (this.stopped) return;
    this.timer = setTimeout(() => {
      this.current = this.tick();
    }, delayMs);
  }

  private async tick(): Promise<void> {
    const now = this.deps.now();
    const today = parisDayOf(now);
    const due = parisTime(today, REPORT_HOUR);
    // Un minuteur peut partir un peu tôt : il attend alors le reste.
    if (now < due) return this.schedule(due.getTime() - now.getTime());
    const retry = await this.attempt(shiftDay(today, -1));
    const next = retry ? RETRY_MS : parisTime(shiftDay(today, 1), REPORT_HOUR).getTime() - now.getTime();
    this.schedule(next);
  }

  /** `true` s'il faut réessayer. */
  private async attempt(day: string): Promise<boolean> {
    let cause: string;
    try {
      if (await this.settledBefore(day)) return false;
      const result = await runReport(this.deps, day);
      if (result !== 'not_sent') {
        this.deps.alerts.clear('report:failed');
        return false;
      }
      cause = 'Slack ne reçoit pas le message';
    } catch (error) {
      this.log.error(`rapport du ${day} en échec : ${error instanceof Error ? error.message : String(error)}`);
      // Le nom seul dans Slack : un message d'erreur Mongo peut citer l'hôte du cluster.
      cause = `${error instanceof Error ? error.name : 'Error'} — détail dans les journaux du conteneur`;
    }
    await this.deps.alerts.raise('report:failed', `Rapport du ${dateLabel(day)} non envoyé, nouvel essai toutes les 10 min`, [cause]);
    return true;
  }

  /**
   * Un envoi déjà tenté ne se recalcule pas à chaque démarrage. Une
   * réservation restée `processing` est un arrêt pendant l'envoi : le message
   * est peut-être parti, il n'est pas renvoyé.
   */
  private async settledBefore(day: string): Promise<boolean> {
    const status = await this.deps.store.sendStatus(day);
    if (status === 'processing') {
      await this.deps.store.settleSend(day, 'uncertain', 'arrêt pendant l’envoi');
      await this.deps.alerts.raise(`report:uncertain:${day}`, `Rapport du ${dateLabel(day)} peut-être non posté, non renvoyé`, [
        'arrêt du service pendant l’envoi',
      ]);
    }
    return status !== null;
  }
}

/** Sans ses variables, le rapport ne tourne pas ; le fil, si. */
export class ReportDisabled implements OnApplicationBootstrap {
  constructor(private readonly log: Pick<ReportLog, 'warn'>) {}

  onApplicationBootstrap(): void {
    this.log.warn('rapport du matin désactivé : STRIPE_KEY_HUB et STRIPE_KEY_LEGACY absentes');
  }
}
