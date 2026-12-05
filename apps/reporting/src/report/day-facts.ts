/**
 * Les faits d'un jour de Paris, lus dans le journal `facts` de hub/api par
 * leur `occurredAt` : l'heure de la source, si bien qu'un webhook rejoué le
 * lendemain compte pour son jour. Lecture seule.
 */
import type { Db, Document } from 'mongodb';
import type { ToEur } from '../stores/store-money';
import { reportEventsOf } from './from-facts';
import { withoutInternalAccounts } from './internal-accounts';
import { parisDayRange } from './paris-day';
import type { ReportEvent } from './report-event';
import { REPORT_FACT_TYPES } from './report-fact';

const PROJECTION = { _id: 1, type: 1, occurredAt: 1, recordedAt: 1, payload: 1 } as const;

/** Les documents bruts du jour ; leur validation revient à `reportEventsOf`. */
export function readDayFacts(factsDb: Db, day: string): Promise<Document[]> {
  const { start, end } = parisDayRange(day);
  return factsDb
    .collection('facts')
    .find({ type: { $in: [...REPORT_FACT_TYPES] }, occurredAt: { $gte: start, $lt: end } }, { projection: PROJECTION })
    .toArray();
}

/**
 * `toEur` convertit les prix store (taux BCE, `apps/reporting/src/stores/store-money.ts`).
 * Les comptes internes (équipe, test) n'y comptent pas.
 */
export async function dayReportEvents(factsDb: Db, day: string, toEur: ToEur): Promise<ReportEvent[]> {
  const documents = await withoutInternalAccounts(factsDb, await readDayFacts(factsDb, day));
  return documents.flatMap((document) => reportEventsOf(document, toEur));
}
