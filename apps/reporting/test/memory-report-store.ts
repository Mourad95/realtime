import type { PastDay } from '../src/report/aggregate';
import type { DayReport } from '../src/report/day-report';
import type { ReportStore, SendStatus } from '../src/report/report-store';

/** `daily_reports` en mémoire, mêmes règles que `MongoReportStore`. */
export class MemoryReportStore implements ReportStore {
  readonly reports = new Map<string, DayReport>();
  readonly slack = new Map<string, { status: SendStatus; detail?: string }>();

  async save(report: DayReport): Promise<void> {
    this.reports.set(report.day, report);
  }

  async sendStatus(day: string): Promise<SendStatus | null> {
    return this.slack.get(day)?.status ?? null;
  }

  async claimSend(day: string): Promise<boolean> {
    const status = this.slack.get(day)?.status;
    if (!this.reports.has(day) || (status !== undefined && status !== 'muted')) return false;
    this.slack.set(day, { status: 'processing' });
    return true;
  }

  async muteSend(day: string): Promise<boolean> {
    if (!this.reports.has(day) || this.slack.has(day)) return false;
    this.slack.set(day, { status: 'muted' });
    return true;
  }

  async settleSend(day: string, status: Exclude<SendStatus, 'processing'>, detail?: string): Promise<void> {
    this.slack.set(day, detail === undefined ? { status } : { status, detail });
  }

  async releaseSend(day: string): Promise<void> {
    if (this.slack.get(day)?.status === 'processing') this.slack.delete(day);
  }

  async history(days: readonly string[]): Promise<PastDay[]> {
    return [...days]
      .sort()
      .flatMap((day) => {
        const report = this.reports.get(day);
        return report ? [{ day, aggregate: report.aggregate }] : [];
      });
  }
}
