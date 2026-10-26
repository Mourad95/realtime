/**
 * Le rapport d'un jour de Paris : faits du journal et ventes Stripe des deux
 * comptes, agrégés. Lecture seule. Sans taux BCE (fichier injoignable), les
 * montants hors euro (stores, PayPal) ressortent « non convertis » au lieu de bloquer le
 * rapport ; une source Stripe ou Mongo en échec, elle, le fait échouer : un
 * rapport sans CA serait faux.
 */
import type { Db } from 'mongodb';
import type { EcbRates } from '../stores/ecb-rates';
import { ecbToEur, eurOnly } from '../stores/store-money';
import { stripeDay, type StripeClients } from '../stripe/stripe-day';
import { aggregate, type Aggregate } from './aggregate';
import { dayReportEvents } from './day-facts';

export interface ReportSources {
  factsDb: Db;
  stripe: StripeClients;
  fetchRates: () => Promise<EcbRates>;
}

export interface DayReport {
  day: string;
  aggregate: Aggregate;
  /** Ids des balance transactions HUB sans fait de paiement. */
  unattributed: string[];
  ecbRates: boolean;
}

export async function computeDayReport(sources: ReportSources, day: string): Promise<DayReport> {
  const rates = await sources.fetchRates().catch(() => null);
  const toEur = rates ? ecbToEur(rates) : eurOnly;
  const [facts, stripe] = await Promise.all([
    dayReportEvents(sources.factsDb, day, toEur),
    stripeDay(sources.stripe, sources.factsDb, day, toEur),
  ]);
  return {
    day,
    aggregate: aggregate([...facts, ...stripe.events]),
    unattributed: stripe.unattributed.map((line) => line.id),
    ecbRates: rates !== null,
  };
}
