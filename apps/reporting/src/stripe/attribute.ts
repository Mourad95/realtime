/**
 * Les lignes Stripe du jour → événements du rapport. Pur.
 *
 * Famille d'une ligne :
 *  - carte GiftUp : compte legacy → apprentissage (ses cartes sont celles de
 *    PianoGo, hub/api `services/reporting/revenueMetricsV2.ts` § achat hors
 *    facture) ; compte HUB → d'après le titre, comme `slack-report`
 *    (`rules.gs` § `giftCardFamily`) ;
 *  - compte legacy : tout entier d'apprentissage (hub/api
 *    `services/facts/stripeBillingFacts.ts` § `familyOf`) ;
 *  - compte HUB : celle du fait `payment.succeeded` de la vente, retrouvé par
 *    `orderReference` (`references`, résolu par `stripe-day.ts`).
 * Une ligne HUB sans fait n'est pas devinée : elle ressort en « non rattachée »
 * et part en alerte.
 */
import { unrecognized, type Family, type ReportEvent } from '../report/report-event';
import { eurOnly, inEur, type Converted } from '../stores/store-money';
import type { BalanceLine } from './balance-line';

export interface SaleFact {
  family: 'learning' | 'transcription';
  kind: string;
}

export interface StripeDay {
  events: ReportEvent[];
  /** Lignes HUB sans fait : comptées nulle part, à signaler. */
  unattributed: BalanceLine[];
}

/** Portage de `slack-report/rules.gs` § `giftCardFamily`. */
export function giftCardFamily(product: string): Family {
  const name = product.trim();
  if (/^(PianoGo|La Touche Musicale)$/i.test(name)) return 'learning';
  if (/Convert$/i.test(name) && !/^GalaxyConvert$/i.test(name)) return 'transcription';
  return 'hub';
}

type Attribution = { family: Family; kind?: string };

function attributionOf(line: BalanceLine, references: ReadonlyMap<string, SaleFact>): Attribution | null {
  if (line.giftCard !== undefined) {
    return { family: line.account === 'legacy' ? 'learning' : giftCardFamily(line.giftCard) };
  }
  if (line.account === 'legacy') return { family: 'learning' };
  return (line.orderReference && references.get(line.orderReference)) || null;
}

/**
 * Euros d'une ligne. Le solde Stripe est en euros (relevé du 19/10) ; une vente
 * réglée sur PayPal reste dans la devise du client et passe au taux BCE.
 */
export type LineToEur = (amount: number, currency: string) => Converted;

const eurOnlyLine: LineToEur = (amount, currency) => inEur(amount, currency, '', eurOnly);

function eventOf(line: BalanceLine, { family, kind }: Attribution, toEur: LineToEur): ReportEvent {
  const money = toEur(line.amount, line.currency);
  if ('unconverted' in money) return { type: 'unconverted', family, ...money.unconverted };
  const amount = money.eur;
  if (line.side === 'refund') return { type: 'refund', family, amount };
  if (line.giftCard !== undefined) return { type: 'gift_card', family, product: line.giftCard, amount };
  return kind ? { type: 'revenue', family, amount, kind } : { type: 'revenue', family, amount };
}

const unattributedExcerpt = (line: BalanceLine) =>
  `${line.side === 'refund' ? 'remboursement' : 'paiement'} ${line.account.toUpperCase()} non rattaché`;

export function attributeLines(
  lines: readonly BalanceLine[],
  references: ReadonlyMap<string, SaleFact>,
  toEur: LineToEur = eurOnlyLine,
): StripeDay {
  const day: StripeDay = { events: [], unattributed: [] };
  for (const line of lines) {
    const attribution = attributionOf(line, references);
    if (attribution) {
      day.events.push(eventOf(line, attribution, toEur));
    } else {
      day.unattributed.push(line);
      day.events.push(unrecognized('stripe', unattributedExcerpt(line)));
    }
  }
  return day;
}
