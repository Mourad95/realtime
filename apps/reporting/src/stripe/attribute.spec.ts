import { describe, expect, it } from 'vitest';
import { attributeLines, giftCardFamily, type SaleFact } from './attribute';
import type { BalanceLine } from './balance-line';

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
    ['PianoGo', 'learning'],
    [' la touche musicale ', 'learning'],
    ['PianoConvert', 'transcription'],
    ['GalaxyConvert', 'hub'],
    ['Carte Pianiste - 3 mois', 'hub'],
  ])('%s → %s', (product, family) => {
    expect(giftCardFamily(product)).toBe(family);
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

  it("met tout le compte legacy en apprentissage, sans lire les faits", () => {
    expect(attributeLines([line({ account: 'legacy', orderReference: 'in_inconnue' })], facts).events).toEqual([
      { type: 'revenue', family: 'learning', amount: 9.99 },
    ]);
  });

  it('compte une carte GiftUp à part, apprentissage sur legacy, par titre sur HUB', () => {
    const lines = [line({ account: 'legacy', giftCard: 'Carte Pianiste' }), line({ giftCard: 'PianoConvert', amount: 20 })];
    expect(attributeLines(lines, facts).events).toEqual([
      { type: 'gift_card', family: 'learning', product: 'Carte Pianiste', amount: 9.99 },
      { type: 'gift_card', family: 'transcription', product: 'PianoConvert', amount: 20 },
    ]);
  });

  it("rembourse une carte GiftUp comme sa vente : 'hub' par défaut sur HUB, apprentissage sur legacy", () => {
    const lines = [
      line({ side: 'refund', giftCard: 'Carte Pianiste - 3 mois', amount: 35.99 }),
      line({ side: 'refund', giftCard: 'PianoConvert', amount: 20 }),
      line({ account: 'legacy', side: 'refund', giftCard: 'Carte Pianiste', amount: 15 }),
      line({ side: 'refund', giftCard: 'Carte Pianiste', amount: 30, currency: 'usd' }),
    ];
    expect(attributeLines(lines, facts).events).toEqual([
      { type: 'refund', family: 'hub', amount: 35.99 },
      { type: 'refund', family: 'transcription', amount: 20 },
      { type: 'refund', family: 'learning', amount: 15 },
      { type: 'unconverted', family: 'hub', currency: 'USD', amount: -30 },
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
