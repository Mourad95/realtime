/**
 * Une balance transaction Stripe réduite à ce que compte le rapport : côté
 * (CA ou remboursement), montant, devise, et ce qui la rattache à une vente.
 *
 * Classement d'après les types de Stripe (docs.stripe.com/reports/balance-transaction-types) :
 *  - `charge` (carte), `payment` (moyen local) : CA ;
 *  - `payment_failure_refund` : un paiement à notification différée (prélèvement
 *    SEPA, ACH…) déjà compté en `payment` a échoué, il retire du CA ;
 *  - `payment_reversal` (« Created when a debit/failure related to a payment is
 *    detected from a banking partner. This balance transaction takes funds that
 *    were previously credited to the merchant for a payment out of the merchant
 *    balance », lu le 2026-11-24) : il retire du CA comme `payment_failure_refund` ;
 *  - `refund`, `payment_refund` : remboursement ;
 *  - `refund_failure` : un remboursement a échoué, les fonds reviennent.
 * Le reste (frais, virements, ajustements de litige…) n'est pas une vente.
 *
 * Rattachement : la PaymentIntent de la source, charge comme remboursement, que
 * la liste déplie (`stripe-day.ts`). Une carte GiftUp se lit donc aussi sur un
 * remboursement (`refund`, `payment_refund`, `refund_failure`).
 *
 * Montant brut (avant frais Stripe), signé du point de vue de son côté.
 *
 * PayPal réglé sur PayPal : Stripe écrit la balance transaction à 0, « car les
 * fonds sont crédités sur votre solde PayPal, sans passer par votre solde
 * Stripe » (docs.stripe.com/payments/paypal/choose-settlement-preference). Le
 * montant et la devise de la vente sont alors ceux de la source PayPal (charge
 * `py_…`, ou remboursement `pyr_…` d'un `payment_refund` comme d'un
 * `refund_failure`), dans la devise du client ; `payment_failure_refund` et
 * `payment_reversal` PayPal ne sont que des gardes (`PAYPAL_SOURCES`). Hors
 * euro, la balance transaction porte quand même son `exchange_rate` (« montant
 * de l'opération × taux = montant », doc de l'API), appliqué aux unités
 * mineures, devises sans décimales comprises : la vente est convertie à ce
 * taux, comme le fait `hub/api` (`services/stripeSettlement.ts`,
 * `montantEurDuReglement`).
 * Une seule source de taux, Stripe ; la BCE ne sert plus qu'aux stores.
 */
import type Stripe from 'stripe';
import { own } from '../own';

export type StripeAccount = 'hub' | 'legacy';
export type LineSide = 'revenue' | 'refund';

export interface BalanceLine {
  id: string;
  account: StripeAccount;
  side: LineSide;
  /** Unités majeures ; négatif pour un paiement ou un remboursement échoué. */
  amount: number;
  /** Code ISO en minuscules : devise du solde Stripe, ou du client pour une vente PayPal sans taux Stripe. */
  currency: string;
  /** `payment_details.order_reference` de la PaymentIntent : facture `in_…` ou session `cs_…`. */
  orderReference?: string;
  /** La PaymentIntent (`pi_…`) : rattachement de repli par sa session Checkout (`stripe-day.ts`). */
  paymentIntent?: string;
  /** Titre de la carte GiftUp, pour une vente ou un remboursement GiftUp. */
  giftCard?: string;
  /** Description hors de « Gift Up: N x <titre> » : l'offre ne se lit pas, `giftCard` vaut `UNREADABLE_GIFT_CARD`. */
  giftCardUnreadable?: true;
}

const SIDES: Readonly<Partial<Record<string, { side: LineSide; sign: 1 | -1 }>>> = {
  charge: { side: 'revenue', sign: 1 },
  payment: { side: 'revenue', sign: 1 },
  payment_failure_refund: { side: 'revenue', sign: 1 },
  payment_reversal: { side: 'revenue', sign: 1 },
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

type Money = { minor: number; currency: string };

type Source = Exclude<Stripe.BalanceTransaction['source'], string | null>;

const isPayPalCharge = (source: Source): source is Stripe.Charge =>
  source.object === 'charge' && source.payment_method_details?.type === 'paypal';

const isPayPalRefund = (source: Source): source is Stripe.Refund =>
  source.object === 'refund' && source.destination_details?.type === 'paypal';

/** Source PayPal attendue par type, et signe de son montant sur la balance transaction. */
type PayPalRule = { matches: (source: Source) => source is Stripe.Charge | Stripe.Refund; sign: 1 | -1 };

const PAYPAL_SOURCES: Readonly<Partial<Record<string, PayPalRule>>> = {
  payment: { matches: isPayPalCharge, sign: 1 },
  payment_refund: { matches: isPayPalRefund, sign: -1 },
  // Un remboursement PayPal échoué rend les fonds : signe inverse du remboursement qu'il annule.
  refund_failure: { matches: isPayPalRefund, sign: 1 },
  // Stripe réserve `payment_failure_refund` aux « ACH, direct debit, and other delayed notification
  // payment methods » (docs.stripe.com/reports/balance-transaction-types), PayPal confirme en
  // « Immédiat » (docs.stripe.com/payments/paypal), lus le 2026-11-24 : garde, pour qu'une vente
  // PayPal annulée sorte du CA plutôt que d'y rester sans trace si Stripe en émettait un. Source
  // supposée charge `py_…` : jamais observée, 0 `payment_failure_refund`, tous moyens, sur tout
  // l'historique HUB et legacy (`stripe_list balance_transactions` filtré par `type`, sans borne
  // de date : une page vide, `hasMore: false`, 2026-11-24) ; une autre source rend `null`.
  payment_failure_refund: { matches: isPayPalCharge, sign: -1 },
  // `payment_reversal` (définition citée en tête de fichier) : hypothèse défensive, sans source.
  // Aucune doc lue ne dit si Stripe en émet pour PayPal ; s'il le fait, la reprise à 0 sort la
  // vente du CA au lieu de l'y laisser. La garde suppose une reprise totale : elle déduit le
  // montant entier de la charge source, une reprise partielle le serait donc en totalité. Source
  // supposée charge `py_…`, jamais observée : 0 `payment_reversal` sur HUB et legacy au même
  // relevé ; une autre source rend `null`, comme `payment_failure_refund`.
  payment_reversal: { matches: isPayPalCharge, sign: -1 },
};

/** La vente réglée sur PayPal portée par la source, montant signé comme sa balance transaction. */
function payPalSettled(type: string, source: Stripe.BalanceTransaction['source']): Money | null {
  const rule = own(PAYPAL_SOURCES, type);
  if (!rule || !source || typeof source === 'string' || !rule.matches(source)) return null;
  const { amount, currency } = source;
  return { minor: rule.sign * amount, currency };
}

/**
 * Une vente réglée sur PayPal hors de la devise du solde, convertie au taux que Stripe porte sur sa
 * balance transaction ; sans taux, elle reste dans la devise du client.
 */
function atStripeRate(money: Money, transaction: Stripe.BalanceTransaction): Money {
  const rate = transaction.exchange_rate;
  if (money.currency.toLowerCase() === transaction.currency.toLowerCase() || !rate || rate <= 0) return money;
  // Arrondi sur la valeur absolue, comme hub/api (`services/stripeSettlement.ts`) : `Math.round`
  // arrondit les demi-centimes vers +∞, un remboursement signé perdrait un centime.
  const minor = Math.sign(money.minor) * Math.round(Math.abs(money.minor) * rate);
  return { minor, currency: transaction.currency };
}

/** Ce que la vente a encaissé : le solde Stripe, ou PayPal quand il l'a réglée. */
function settledMoney(transaction: Stripe.BalanceTransaction): Money | null {
  if (transaction.amount !== 0) return { minor: transaction.amount, currency: transaction.currency };
  const payPal = payPalSettled(transaction.type, transaction.source);
  return payPal && payPal.minor !== 0 ? atStripeRate(payPal, transaction) : null;
}

/** Unités mineures → majeures, d'après la norme ISO 4217 de la devise (0 pour le yen). */
function toMajor(minor: number, currency: string): number {
  const { maximumFractionDigits } = new Intl.NumberFormat('en', { style: 'currency', currency }).resolvedOptions();
  return minor / 10 ** (maximumFractionDigits ?? 2);
}

/** Libellé d'une carte au titre illisible ; l'illisibilité se lit sur `giftCardUnreadable`, pas sur ce texte. */
const UNREADABLE_GIFT_CARD = 'GiftUp';

type Sale = Pick<BalanceLine, 'orderReference' | 'paymentIntent' | 'giftCard' | 'giftCardUnreadable'>;

function giftCardOf(intent: Stripe.PaymentIntent): Sale {
  const title = GIFT_UP_TITLE.exec(intent.description ?? '')?.[1]?.trim();
  return title ? { giftCard: title } : { giftCard: UNREADABLE_GIFT_CARD, giftCardUnreadable: true };
}

function saleOf(intent: Stripe.PaymentIntent | null): Sale {
  if (!intent) return {};
  if (intent.metadata?.[GIFT_UP_ORDER]) return giftCardOf(intent);
  const reference = intent.payment_details?.order_reference;
  return { ...(reference ? { orderReference: reference } : {}), ...(intent.id ? { paymentIntent: intent.id } : {}) };
}

/** La ligne d'une balance transaction, ou `null` si elle n'est pas une vente (ou vaut 0, PayPal compris). */
export function balanceLineOf(account: StripeAccount, transaction: Stripe.BalanceTransaction): BalanceLine | null {
  const classified = own(SIDES, transaction.type);
  const money = classified && settledMoney(transaction);
  if (!classified || !money) return null;
  return {
    id: transaction.id,
    account,
    side: classified.side,
    amount: classified.sign * toMajor(money.minor, money.currency),
    currency: money.currency.toLowerCase(),
    ...saleOf(paymentIntentOf(transaction.source)),
  };
}
