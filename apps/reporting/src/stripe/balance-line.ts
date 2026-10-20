/**
 * Une balance transaction Stripe réduite à ce que compte le rapport : côté
 * (CA ou remboursement), montant, devise, et ce qui la rattache à une vente.
 *
 * Classement d'après les types de Stripe (docs.stripe.com/reports/balance-transaction-types) :
 *  - `charge` (carte), `payment` (moyen local) : CA ;
 *  - `payment_failure_refund` : un paiement différé (SEPA…) déjà compté en
 *    `payment` a échoué, il retire du CA ;
 *  - `refund`, `payment_refund` : remboursement ;
 *  - `refund_failure` : un remboursement a échoué, les fonds reviennent.
 * Le reste (frais, virements, ajustements de litige…) n'est pas une vente.
 *
 * Montant brut (avant frais Stripe), signé du point de vue de son côté.
 */
import type Stripe from 'stripe';

export type StripeAccount = 'hub' | 'legacy';
export type LineSide = 'revenue' | 'refund';

export interface BalanceLine {
  id: string;
  account: StripeAccount;
  side: LineSide;
  /** Unités majeures ; négatif pour un paiement ou un remboursement échoué. */
  amount: number;
  /** Code ISO en minuscules, la devise du solde Stripe. */
  currency: string;
  /** `payment_details.order_reference` de la PaymentIntent : facture `in_…` ou session `cs_…`. */
  orderReference?: string;
  /** Titre de la carte GiftUp, pour une vente GiftUp. */
  giftCard?: string;
}

const SIDES: Readonly<Partial<Record<string, { side: LineSide; sign: 1 | -1 }>>> = {
  charge: { side: 'revenue', sign: 1 },
  payment: { side: 'revenue', sign: 1 },
  payment_failure_refund: { side: 'revenue', sign: 1 },
  refund: { side: 'refund', sign: -1 },
  payment_refund: { side: 'refund', sign: -1 },
  refund_failure: { side: 'refund', sign: -1 },
};

// GiftUp ne pose pas d'`order_reference` ; sa métadonnée et sa description
// (« Gift Up: 1 x <titre> ») le désignent (relevé des PaymentIntents legacy du 19/10).
const GIFT_UP_ORDER = 'Gift Up Order Id';
const GIFT_UP_TITLE = /^Gift Up:\s*\d+\s*x\s*(.+)$/i;

/** La PaymentIntent de la source (charge ou remboursement), si la liste l'a dépliée. */
function paymentIntentOf(source: Stripe.BalanceTransaction['source']): Stripe.PaymentIntent | null {
  if (!source || typeof source === 'string') return null;
  const intent = (source as { payment_intent?: unknown }).payment_intent;
  return intent && typeof intent === 'object' ? (intent as Stripe.PaymentIntent) : null;
}

/** Unités mineures → majeures, d'après la norme ISO 4217 de la devise (0 pour le yen). */
function toMajor(minor: number, currency: string): number {
  const { maximumFractionDigits } = new Intl.NumberFormat('en', { style: 'currency', currency }).resolvedOptions();
  return minor / 10 ** (maximumFractionDigits ?? 2);
}

function saleOf(intent: Stripe.PaymentIntent | null): Pick<BalanceLine, 'orderReference' | 'giftCard'> {
  if (!intent) return {};
  if (intent.metadata?.[GIFT_UP_ORDER]) {
    return { giftCard: GIFT_UP_TITLE.exec(intent.description ?? '')?.[1]?.trim() || 'GiftUp' };
  }
  const reference = intent.payment_details?.order_reference;
  return reference ? { orderReference: reference } : {};
}

/** La ligne d'une balance transaction, ou `null` si elle n'est pas une vente (ou vaut 0). */
export function balanceLineOf(account: StripeAccount, transaction: Stripe.BalanceTransaction): BalanceLine | null {
  const classified = SIDES[transaction.type];
  if (!classified || transaction.amount === 0) return null;
  return {
    id: transaction.id,
    account,
    side: classified.side,
    amount: classified.sign * toMajor(transaction.amount, transaction.currency),
    currency: transaction.currency.toLowerCase(),
    ...saleOf(paymentIntentOf(transaction.source)),
  };
}
