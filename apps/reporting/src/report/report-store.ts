/**
 * `daily_reports` (base du service) : un document par jour de Paris, sous
 * `_id` = AAAA-MM-JJ. Un rejeu recalcule le document ; l'envoi Slack, lui, a
 * lieu au plus une fois : `slack` est posé avant l'envoi (réservation), si
 * bien qu'un second lanceur (CLI pendant le service, reprise après un arrêt
 * brutal) n'envoie rien.
 */
import type { Collection, Db } from 'mongodb';
import type { PastAggregate, PastDay } from './aggregate';
import type { DayReport } from './day-report';

/**
 * `muted` : envoi coupé (`REPORT_SLACK`). Réglé pour le service, qui ne le
 * recalcule pas ; un rejeu avec l'envoi ouvert peut encore le poster.
 */
export type SendStatus = 'processing' | 'sent' | 'failed' | 'uncertain' | 'muted';

export interface ReportStore {
  save(report: DayReport): Promise<void>;
  /** `null` : jamais envoyé. */
  sendStatus(day: string): Promise<SendStatus | null>;
  /** Réserve l'envoi d'un jour jamais tenté ou `muted` ; `false` sinon. */
  claimSend(day: string): Promise<boolean>;
  /** Règle `muted` un jour jamais tenté, en une écriture ; `false` sinon. */
  muteSend(day: string): Promise<boolean>;
  settleSend(day: string, status: Exclude<SendStatus, 'processing'>, detail?: string): Promise<void>;
  /** Rend un envoi réservé dont rien n'est parti. */
  releaseSend(day: string): Promise<void>;
  /** Les jours enregistrés parmi `days`, dans l'ordre des jours ; un jour absent est omis. */
  history(days: readonly string[]): Promise<PastDay[]>;
}

interface DailyReportDocument {
  _id: string;
  aggregate: PastAggregate;
  unattributed: string[];
  ecbRates: boolean;
  computedAt: Date;
  slack?: { status: SendStatus; at: Date; detail?: string };
}

export class MongoReportStore implements ReportStore {
  private readonly reports: Collection<DailyReportDocument>;

  constructor(reportingDb: Db, private readonly now: () => Date = () => new Date()) {
    this.reports = reportingDb.collection('daily_reports');
  }

  async save({ day, aggregate, unattributed, ecbRates }: DayReport): Promise<void> {
    await this.reports.updateOne(
      { _id: day },
      { $set: { aggregate, unattributed, ecbRates, computedAt: this.now() } },
      { upsert: true },
    );
  }

  async sendStatus(day: string): Promise<SendStatus | null> {
    const doc = await this.reports.findOne({ _id: day }, { projection: { slack: 1 } });
    return doc?.slack?.status ?? null;
  }

  async claimSend(day: string): Promise<boolean> {
    const result = await this.reports.updateOne(
      { _id: day, $or: [{ slack: { $exists: false } }, { 'slack.status': 'muted' }] },
      { $set: { slack: { status: 'processing', at: this.now() } } },
    );
    return result.modifiedCount === 1;
  }

  async muteSend(day: string): Promise<boolean> {
    const result = await this.reports.updateOne(
      { _id: day, slack: { $exists: false } },
      { $set: { slack: { status: 'muted', at: this.now() } } },
    );
    return result.modifiedCount === 1;
  }

  async settleSend(day: string, status: Exclude<SendStatus, 'processing'>, detail?: string): Promise<void> {
    const slack = detail === undefined ? { status, at: this.now() } : { status, at: this.now(), detail };
    await this.reports.updateOne({ _id: day }, { $set: { slack } });
  }

  async releaseSend(day: string): Promise<void> {
    await this.reports.updateOne({ _id: day, 'slack.status': 'processing' }, { $unset: { slack: '' } });
  }

  async history(days: readonly string[]): Promise<PastDay[]> {
    const docs = await this.reports
      .find({ _id: { $in: [...days] } }, { projection: { aggregate: 1 } })
      .sort({ _id: 1 })
      .toArray();
    return docs.map((doc) => ({ day: doc._id, aggregate: doc.aggregate }));
  }
}
