import type Stripe from 'stripe';
import { describe, expect, it } from 'vitest';
import { balanceLineOf } from './balance-line';

type Intent = { id?: string; metadata?: Record<string, string>; description?: string | null; payment_details?: { order_reference: string | null } };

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
    ['payment_reversal', -999, 'revenue', -9.99],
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

  it.each(['constructor', 'toString', '__proto__'])('ignore %s, hérité du prototype, même à montant non nul', (type) => {
    expect(balanceLineOf('hub', transaction(type, 999, invoiceIntent))).toBeNull();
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
    expect(balanceLineOf('hub', transaction('charge', 5000, intent))).toMatchObject({ giftCard: 'GiftUp', giftCardUnreadable: true });
  });

  it('distingue une carte titrée « GiftUp » d’une carte illisible', () => {
    const intent = { metadata: { 'Gift Up Order Id': 'o1' }, description: 'Gift Up: 1 x GiftUp' };
    const line = balanceLineOf('hub', transaction('charge', 5000, intent));
    expect(line).toMatchObject({ giftCard: 'GiftUp' });
    expect(line).not.toHaveProperty('giftCardUnreadable');
  });

  const solo = { description: 'Gift Up: 1 x Carte SOLO - 12 mois', giftCard: 'Carte SOLO - 12 mois' };
  const unreadable = { description: null, giftCard: 'GiftUp' };
  it.each([
    { type: 'refund', minor: -5000, amount: 50, ...unreadable },
    { type: 'payment_refund', minor: -5000, amount: 50, ...unreadable },
    { type: 'refund', minor: -5000, amount: 50, ...solo },
    { type: 'payment_refund', minor: -5000, amount: 50, ...solo },
    // Un remboursement échoué rend les fonds : il annule le remboursement de la carte.
    { type: 'refund_failure', minor: 5000, amount: -50, ...solo },
  ])('lit la carte d’un remboursement $type sur la PaymentIntent de sa source : $giftCard', ({ type, minor, amount, description, giftCard }) => {
    const intent = { metadata: { 'Gift Up Order Id': 'o1' }, description };
    const refund = { id: 'txn_2', type, amount: minor, currency: 'eur', source: { object: 'refund', payment_intent: intent } };
    expect(balanceLineOf('hub', refund as unknown as Stripe.BalanceTransaction)).toMatchObject({ side: 'refund', amount, giftCard });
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

  it('garde la PaymentIntent, pour un rattachement de repli', () => {
    const intent = { id: 'pi_1', metadata: {}, payment_details: { order_reference: null } };
    expect(balanceLineOf('hub', transaction('charge', 999, intent))).toEqual({
      id: 'txn_1',
      account: 'hub',
      side: 'revenue',
      amount: 9.99,
      currency: 'eur',
      paymentIntent: 'pi_1',
    });
  });

  it("lit une source restée en identifiant comme une ligne sans rattachement", () => {
    const tx = { ...transaction('charge', 999), source: 'ch_1' } as unknown as Stripe.BalanceTransaction;
    expect(balanceLineOf('hub', tx)).toEqual({ id: 'txn_1', account: 'hub', side: 'revenue', amount: 9.99, currency: 'eur' });
  });

  describe('PayPal réglé sur PayPal : balance transaction à 0, montant sur la source', () => {
    const payPal = (type: string, source: Record<string, unknown>, exchangeRate: number | null = null, intent: Intent = invoiceIntent) =>
      ({
        id: 'txn_pp',
        type,
        amount: 0,
        currency: 'eur',
        exchange_rate: exchangeRate,
        source: { ...source, payment_intent: intent },
      }) as unknown as Stripe.BalanceTransaction;
    const charge = (amount: number, currency = 'eur', method = 'paypal') => ({
      object: 'charge',
      amount,
      currency,
      payment_method_details: { type: method },
    });
    const refund = (amount: number, method = 'paypal', currency = 'eur') => ({
      object: 'refund',
      amount,
      currency,
      destination_details: { type: method },
    });

    it('compte le paiement au montant de la charge py_', () => {
      expect(balanceLineOf('hub', payPal('payment', charge(900)))).toEqual({
        id: 'txn_pp',
        account: 'hub',
        side: 'revenue',
        amount: 9,
        currency: 'eur',
        orderReference: 'in_1',
      });
    });

    it('compte le remboursement au montant du remboursement pyr_', () => {
      expect(balanceLineOf('legacy', payPal('payment_refund', refund(6299)))).toMatchObject({ side: 'refund', amount: 62.99, currency: 'eur' });
    });

    it('annule le remboursement PayPal échoué au montant de sa source pyr_', () => {
      expect(balanceLineOf('legacy', payPal('refund_failure', refund(6299)))).toMatchObject({ side: 'refund', amount: -62.99, currency: 'eur' });
    });

    it('convertit au taux Stripe un remboursement PayPal échoué hors euro et garde sa carte', () => {
      const intent = { id: 'pi_gu', metadata: { 'Gift Up Order Id': 'o1' }, description: 'Gift Up: 1 x Carte SOLO - 12 mois' };
      expect(balanceLineOf('hub', payPal('refund_failure', refund(1399, 'paypal', 'usd'), 0.892618, intent))).toEqual({
        id: 'txn_pp',
        account: 'hub',
        side: 'refund',
        amount: -12.49,
        currency: 'eur',
        giftCard: 'Carte SOLO - 12 mois',
      });
    });

    // Taux relevés sur les balance transactions PayPal HUB du 18/11 (sondes de la PR).
    it('convertit une vente hors euro au taux Stripe de la balance transaction', () => {
      expect(balanceLineOf('hub', payPal('payment', charge(1399, 'usd'), 0.892618))).toMatchObject({ amount: 12.49, currency: 'eur' });
    });

    it('applique le taux aux unités entières de Stripe, devise sans décimales comprise', () => {
      expect(balanceLineOf('hub', payPal('payment', charge(4990, 'clp'), 0.0910123))).toMatchObject({ amount: 4.54, currency: 'eur' });
    });

    it('convertit un remboursement hors euro au taux Stripe', () => {
      expect(balanceLineOf('hub', payPal('payment_refund', refund(1399, 'paypal', 'usd'), 0.892618))).toMatchObject({
        side: 'refund',
        amount: 12.49,
        currency: 'eur',
      });
    });

    it('lit la carte d’un remboursement PayPal à 0 sur la PaymentIntent de sa source', () => {
      const intent = { id: 'pi_gu', metadata: { 'Gift Up Order Id': 'o1' }, description: 'Gift Up: 1 x Carte Pianiste - 3 mois' };
      expect(balanceLineOf('legacy', payPal('payment_refund', refund(3599), null, intent))).toEqual({
        id: 'txn_pp',
        account: 'legacy',
        side: 'refund',
        amount: 35.99,
        currency: 'eur',
        giftCard: 'Carte Pianiste - 3 mois',
      });
    });

    it('garde la carte illisible d’un remboursement PayPal converti au taux Stripe', () => {
      const intent = { id: 'pi_gu', metadata: { 'Gift Up Order Id': 'o1' }, description: null };
      expect(balanceLineOf('hub', payPal('payment_refund', refund(1000, 'paypal', 'usd'), 0.5, intent))).toEqual({
        id: 'txn_pp',
        account: 'hub',
        side: 'refund',
        amount: 5,
        currency: 'eur',
        giftCard: 'GiftUp',
        giftCardUnreadable: true,
      });
    });

    it('arrondit un remboursement sur sa valeur absolue, comme hub/api', () => {
      // 1001 × 0,5 = 500,5 tout juste : `Math.round(-500,5)` donne -500, hub/api compte 501.
      expect(balanceLineOf('hub', payPal('payment_refund', refund(1001, 'paypal', 'usd'), 0.5))).toMatchObject({ amount: 5.01 });
    });

    it('garde la devise du client sans taux Stripe, sans taux inventé', () => {
      expect(balanceLineOf('hub', payPal('payment', charge(1299, 'usd')))).toMatchObject({ amount: 12.99, currency: 'usd' });
      expect(balanceLineOf('hub', payPal('payment_refund', refund(1299, 'paypal', 'usd')))).toMatchObject({ side: 'refund', amount: 12.99, currency: 'usd' });
      expect(balanceLineOf('hub', payPal('payment', charge(1299, 'usd'), 0))).toMatchObject({ amount: 12.99, currency: 'usd' });
    });

    it('retire du CA une vente PayPal annulée par payment_failure_refund', () => {
      expect(balanceLineOf('hub', payPal('payment_failure_refund', charge(900)))).toMatchObject({ side: 'revenue', amount: -9, currency: 'eur' });
      expect(balanceLineOf('hub', payPal('payment_failure_refund', charge(1399, 'usd'), 0.892618))).toMatchObject({
        side: 'revenue',
        amount: -12.49,
        currency: 'eur',
      });
      expect(balanceLineOf('hub', payPal('payment_failure_refund', charge(1299, 'usd')))).toMatchObject({ amount: -12.99, currency: 'usd' });
    });

    it('retire du CA une vente PayPal reprise par payment_reversal', () => {
      expect(balanceLineOf('hub', payPal('payment_reversal', charge(900)))).toMatchObject({ side: 'revenue', amount: -9, currency: 'eur' });
      expect(balanceLineOf('hub', payPal('payment_reversal', charge(1299, 'usd')))).toMatchObject({ amount: -12.99, currency: 'usd' });
    });

    it("n'applique pas de taux à une vente déjà en euro", () => {
      expect(balanceLineOf('hub', payPal('payment', charge(900), 1))).toMatchObject({ amount: 9, currency: 'eur' });
    });

    it.each([
      ['un autre moyen de paiement', 'payment', charge(900, 'eur', 'klarna')],
      ['un remboursement hors PayPal', 'payment_refund', refund(900, 'card')],
      ['un remboursement échoué hors PayPal', 'refund_failure', refund(900, 'card')],
      ['un paiement échoué hors PayPal', 'payment_failure_refund', charge(900, 'eur', 'sepa_debit')],
      ['un paiement échoué PayPal dont la source est un remboursement', 'payment_failure_refund', refund(900)],
      ['une reprise PayPal dont la source est un remboursement', 'payment_reversal', refund(900)],
      ['un type hérité du prototype', 'constructor', charge(900)],
      ['une source qui ne correspond pas au type', 'payment', refund(900)],
      ['une charge PayPal à 0', 'payment', charge(0)],
    ])('ignore %s à 0', (_name, type, source) => {
      expect(balanceLineOf('hub', payPal(type as string, source as Record<string, unknown>))).toBeNull();
    });

    it('ignore une balance transaction à 0 dont la source est restée en identifiant', () => {
      const tx = { id: 'txn_pp', type: 'payment', amount: 0, currency: 'eur', source: 'py_1' } as unknown as Stripe.BalanceTransaction;
      expect(balanceLineOf('hub', tx)).toBeNull();
    });
  });
});
