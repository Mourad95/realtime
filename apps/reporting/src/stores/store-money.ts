/**
 * Le montant d'une notification store en euros : prix du store (ou tarif de
 * repli `priceSource: list`, déjà en euros) au taux BCE du jour du fait. Les
 * taux fixes de l'Apps Script (`slack-report/currency.gs`) ne servent plus.
 */
import { rateFor, type EcbRates } from './ecb-rates';

/** Euros d'un montant en unités majeures, ou `null` sans taux. */
export type ToEur = (amount: number, currency: string, day: string) => number | null;

/** Sans taux BCE (fichier injoignable), seul l'euro se convertit. */
export const eurOnly: ToEur = (amount, currency) => (currency === 'EUR' ? amount : null);

export function ecbToEur(rates: EcbRates): ToEur {
  return (amount, currency, day) => {
    const rate = rateFor(rates, currency, day);
    return rate === null ? null : amount / rate;
  };
}

export type StoreMoney = { eur: number } | { unconverted: { currency: string; amount: number } } | null;

const round2 = (x: number) => Math.round(x * 100) / 100;

/** `null` quand la notification ne porte pas de prix. */
export function storeMoney(
  price: { priceMillis?: number; currency?: string },
  occurredAt: Date,
  toEur: ToEur,
): StoreMoney {
  if (price.priceMillis === undefined || !price.currency) return null;
  const amount = price.priceMillis / 1000;
  const currency = price.currency.toUpperCase();
  const eur = toEur(amount, currency, occurredAt.toISOString().slice(0, 10));
  return eur === null ? { unconverted: { currency, amount } } : { eur: round2(eur) };
}
