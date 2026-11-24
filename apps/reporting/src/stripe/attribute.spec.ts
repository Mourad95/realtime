import type Stripe from 'stripe';
import { describe, expect, it } from 'vitest';
import { attributeLines, giftCardFamily, type SaleFact } from './attribute';
import { balanceLineOf, type BalanceLine } from './balance-line';

const line = (extra: Partial<BalanceLine>): BalanceLine => ({
  id: 'txn',
  account: 'hub',
  side: 'revenue',
  amount: 9.99,
  currency: 'eur',
  ...extra,
});

const facts = new Map<string, SaleFact>([
  ['in_t', { family: 'transcription', kind: 'renewal' }],
  ['cs_l', { family: 'learning', kind: 'new' }],
]);

describe('giftCardFamily', () => {
  it.each([
    ['Carta Pianista - 3 mesi', 'learning'],
    ['Carte Légende - À vie ∞', 'learning'],
    ['Carte SOLO - 12 mois | 10 Transcriptions par mois', 'transcription'],
    ['Carta GALAXY - 12 mesi | 100 trascrizioni al mese', 'transcription'],
    ['Carte UNIVERSE - 12 mois | 300 Transcriptions par mois + PianoGo', 'transcription'],
    ['GalaxyConvert', 'learning'],
    ['Tarjeta solo para pianistas', 'learning'],
  ])('%s → %s', (title, family) => {
    expect(giftCardFamily(title)).toBe(family);
  });
});

describe('attributeLines', () => {
  it('rattache une vente HUB à la famille et au type de son fait', () => {
    expect(attributeLines([line({ orderReference: 'in_t' }), line({ orderReference: 'cs_l', amount: 5 })], facts)).toEqual({
      events: [
        { type: 'revenue', family: 'transcription', amount: 9.99, kind: 'renewal' },
        { type: 'revenue', family: 'learning', amount: 5, kind: 'new' },
      ],
      unattributed: [],
    });
  });

  it('compte un remboursement HUB dans la famille du paiement', () => {
    expect(attributeLines([line({ side: 'refund', orderReference: 'in_t' })], facts).events).toEqual([
      { type: 'refund', family: 'transcription', amount: 9.99 },
    ]);
  });

  it('si la source porte une PaymentIntent dépliée avec order_reference, déduit la reprise HUB du CA de la famille de son fait', () => {
    // Forme supposée : aucun `payment_reversal` observé (`apps/reporting/CLAUDE.md`), la source est
    // montée comme celle d'une charge. Une autre forme passe par le repli ou l'alerte (`stripe-day.spec.ts`).
    const reversal = {
      id: 'txn',
      type: 'payment_reversal',
      amount: -999,
      currency: 'eur',
      source: {
        object: 'charge',
        payment_intent: { id: 'pi_t', metadata: {}, payment_details: { order_reference: 'in_t' } },
      },
    } as unknown as Stripe.BalanceTransaction;
    const parsed = balanceLineOf('hub', reversal);
    expect(parsed).toMatchObject({ side: 'revenue', amount: -9.99, orderReference: 'in_t' });
    expect(attributeLines([parsed as BalanceLine], facts)).toEqual({
      events: [{ type: 'revenue', family: 'transcription', amount: -9.99, kind: 'renewal' }],
      unattributed: [],
    });
  });

  describe('reprise payment_reversal sans payment_intent', () => {
    const reversal: Partial<Stripe.BalanceTransaction> = {
      id: 'txn',
      type: 'payment_reversal',
      amount: -999,
      currency: 'eur',
      source: { object: 'charge', payment_intent: null } as Stripe.Charge,
    };
    const reversalLine = (account: 'hub' | 'legacy'): BalanceLine => {
      const parsed = balanceLineOf(account, reversal as Stripe.BalanceTransaction);
      expect(parsed).not.toBeNull();
      return parsed as BalanceLine;
    };

    it('ne déduit pas du CA une reprise HUB non rattachée, la signale en alerte', () => {
      const hub = reversalLine('hub');
      expect(hub.orderReference).toBeUndefined();
      expect(attributeLines([hub], facts).events).toEqual([
        { type: 'unrecognized', family: 'hub', bot: 'stripe', excerpt: 'paiement HUB non rattaché' },
      ]);
    });

    it('déduit une reprise legacy de l\'apprentissage', () => {
      expect(attributeLines([reversalLine('legacy')], facts).events).toEqual([
        { type: 'revenue', family: 'learning', amount: -9.99 },
      ]);
    });
  });

  it("met tout le compte legacy en apprentissage, sans lire les faits", () => {
    expect(attributeLines([line({ account: 'legacy', orderReference: 'in_inconnue' })], facts).events).toEqual([
      { type: 'revenue', family: 'learning', amount: 9.99 },
    ]);
  });

  it('compte une carte GiftUp à part, apprentissage sur legacy, par offre sur HUB, au Hub seul si illisible (pas si titrée « GiftUp »)', () => {
    const lines = [
      line({ account: 'legacy', giftCard: 'Carte SOLO - 12 mois' }),
      line({ giftCard: 'Carte SOLO - 12 mois', amount: 48 }),
      line({ giftCard: 'Carta Pianista - 3 mesi', amount: 35.99 }),
      line({ giftCard: 'GiftUp', giftCardUnreadable: true, amount: 20 }),
      line({ account: 'legacy', giftCard: 'GiftUp', giftCardUnreadable: true, amount: 15 }),
      line({ giftCard: 'GiftUp', amount: 10 }),
    ];
    expect(attributeLines(lines, facts).events).toEqual([
      { type: 'gift_card', family: 'learning', product: 'Carte SOLO - 12 mois', amount: 9.99 },
      { type: 'gift_card', family: 'transcription', product: 'Carte SOLO - 12 mois', amount: 48 },
      { type: 'gift_card', family: 'learning', product: 'Carta Pianista - 3 mesi', amount: 35.99 },
      { type: 'gift_card', family: 'hub', product: 'GiftUp', amount: 20 },
      { type: 'gift_card', family: 'learning', product: 'GiftUp', amount: 15 },
      { type: 'gift_card', family: 'learning', product: 'GiftUp', amount: 10 },
    ]);
  });

  it('rembourse une carte GiftUp dans la famille de sa vente', () => {
    const lines = [
      line({ side: 'refund', giftCard: 'Carte Pianiste - 3 mois', amount: 35.99 }),
      line({ side: 'refund', giftCard: 'Carte GALAXY - 12 mois', amount: 20 }),
      line({ account: 'legacy', side: 'refund', giftCard: 'Carte GALAXY - 12 mois', amount: 15 }),
      line({ side: 'refund', giftCard: 'Carte UNIVERSE - 12 mois', amount: 30, currency: 'usd' }),
      line({ side: 'refund', giftCard: 'GiftUp', giftCardUnreadable: true, amount: 12 }),
      line({ side: 'refund', giftCard: 'GiftUp', giftCardUnreadable: true, amount: 8, currency: 'usd' }),
      line({ account: 'legacy', side: 'refund', giftCard: 'GiftUp', giftCardUnreadable: true, amount: 7 }),
    ];
    expect(attributeLines(lines, facts).events).toEqual([
      { type: 'refund', family: 'learning', amount: 35.99 },
      { type: 'refund', family: 'transcription', amount: 20 },
      { type: 'refund', family: 'learning', amount: 15 },
      { type: 'unconverted', family: 'transcription', currency: 'USD', amount: -30 },
      { type: 'refund', family: 'hub', amount: 12 },
      { type: 'unconverted', family: 'hub', currency: 'USD', amount: -8 },
      { type: 'refund', family: 'learning', amount: 7 },
    ]);
  });

  it("annule dans la famille de la carte le remboursement d'une carte GiftUp quand il échoue (refund_failure)", () => {
    // Hors euro, un remboursement se déduit au signe inverse (`eventOf`) : l'échec de -12,49 rend +12,49.
    const lines = [
      line({ side: 'refund', giftCard: 'Carte GALAXY - 12 mois', amount: -62.99 }),
      line({ side: 'refund', giftCard: 'Carta Pianista - 3 mesi', amount: -35.99 }),
      line({ side: 'refund', giftCard: 'GiftUp', giftCardUnreadable: true, amount: -12 }),
      line({ account: 'legacy', side: 'refund', giftCard: 'GiftUp', giftCardUnreadable: true, amount: -7 }),
      line({ side: 'refund', giftCard: 'Carte SOLO - 12 mois', amount: -12.49, currency: 'usd' }),
    ];
    expect(attributeLines(lines, facts).events).toEqual([
      { type: 'refund', family: 'transcription', amount: -62.99 },
      { type: 'refund', family: 'learning', amount: -35.99 },
      { type: 'refund', family: 'hub', amount: -12 },
      { type: 'refund', family: 'learning', amount: -7 },
      { type: 'unconverted', family: 'transcription', currency: 'USD', amount: 12.49 },
    ]);
  });

  it('sort une ligne HUB sans fait du CA et la signale', () => {
    const orphan = line({ orderReference: 'in_absente' });
    const refund = line({ side: 'refund' });
    expect(attributeLines([orphan, refund], facts)).toEqual({
      events: [
        { type: 'unrecognized', family: 'hub', bot: 'stripe', excerpt: 'paiement HUB non rattaché' },
        { type: 'unrecognized', family: 'hub', bot: 'stripe', excerpt: 'remboursement HUB non rattaché' },
      ],
      unattributed: [orphan, refund],
    });
  });

  it("affiche à part un montant dans une autre devise que l'euro", () => {
    expect(attributeLines([line({ currency: 'usd', orderReference: 'in_t' })], facts).events).toEqual([
      { type: 'unconverted', family: 'transcription', currency: 'USD', amount: 9.99 },
    ]);
  });

  it('déduit un remboursement non converti des ventes de sa devise', () => {
    const refund = line({ currency: 'usd', orderReference: 'in_t', side: 'refund' });
    expect(attributeLines([refund], facts).events).toEqual([
      { type: 'unconverted', family: 'transcription', currency: 'USD', amount: -9.99 },
    ]);
  });
});
