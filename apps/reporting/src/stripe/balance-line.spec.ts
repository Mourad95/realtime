import type Stripe from 'stripe';
import { describe, expect, it } from 'vitest';
import { balanceLineOf } from './balance-line';

type Intent = { metadata?: Record<string, string>; description?: string | null; payment_details?: { order_reference: string | null } };

const transaction = (type: string, amount: number, intent?: Intent | string | null, currency = 'eur') =>
  ({
    id: 'txn_1',
    type,
    amount,
    currency,
    source: intent === undefined ? null : { object: 'charge', payment_intent: intent },
  }) as unknown as Stripe.BalanceTransaction;

const invoiceIntent: Intent = { metadata: {}, payment_details: { order_reference: 'in_1' } };

describe('balanceLineOf', () => {
  it.each([
    ['charge', 999, 'revenue', 9.99],
    ['payment', 999, 'revenue', 9.99],
    ['payment_failure_refund', -999, 'revenue', -9.99],
    ['refund', -999, 'refund', 9.99],
    ['payment_refund', -999, 'refund', 9.99],
    ['refund_failure', 999, 'refund', -9.99],
  ])('%s %d → %s %d', (type, amount, side, expected) => {
    expect(balanceLineOf('hub', transaction(type, amount, invoiceIntent))).toEqual({
      id: 'txn_1',
      account: 'hub',
      side,
      amount: expected,
      currency: 'eur',
      orderReference: 'in_1',
    });
  });

  it.each(['stripe_fee', 'payout', 'adjustment'])("ignore %s, qui n'est pas une vente", (type) => {
    expect(balanceLineOf('hub', transaction(type, -500, invoiceIntent))).toBeNull();
  });

  it('ignore une vente à 0', () => {
    expect(balanceLineOf('hub', transaction('charge', 0, invoiceIntent))).toBeNull();
  });

  it("convertit d'après les décimales de la devise", () => {
    expect(balanceLineOf('legacy', transaction('charge', 1200, invoiceIntent, 'JPY'))).toMatchObject({
      amount: 1200,
      currency: 'jpy',
    });
  });

  it('reconnaît une carte GiftUp à sa métadonnée et lit son titre', () => {
    const intent = { metadata: { 'Gift Up Order Id': 'o1' }, description: 'Gift Up: 2 x Carte Pianiste - 3 mois ' };
    expect(balanceLineOf('legacy', transaction('charge', 5000, intent))).toEqual({
      id: 'txn_1',
      account: 'legacy',
      side: 'revenue',
      amount: 50,
      currency: 'eur',
      giftCard: 'Carte Pianiste - 3 mois',
    });
  });

  it('nomme « GiftUp » une carte dont la description est illisible', () => {
    const intent = { metadata: { 'Gift Up Order Id': 'o1' }, description: null };
    expect(balanceLineOf('hub', transaction('charge', 5000, intent))).toMatchObject({ giftCard: 'GiftUp' });
  });

  it.each([
    ['sans source', undefined],
    ['PaymentIntent non dépliée', 'pi_1'],
    ['sans PaymentIntent', null],
    ['sans order_reference', { metadata: {}, payment_details: { order_reference: null } }],
  ])('%s : ligne sans rattachement', (_name, intent) => {
    const line = balanceLineOf('hub', transaction('charge', 999, intent as Intent));
    expect(line).not.toHaveProperty('orderReference');
    expect(line).not.toHaveProperty('giftCard');
  });

  it("lit une source restée en identifiant comme une ligne sans rattachement", () => {
    const tx = { ...transaction('charge', 999), source: 'ch_1' } as unknown as Stripe.BalanceTransaction;
    expect(balanceLineOf('hub', tx)).toEqual({ id: 'txn_1', account: 'hub', side: 'revenue', amount: 9.99, currency: 'eur' });
  });
});
