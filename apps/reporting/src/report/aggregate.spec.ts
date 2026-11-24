import { describe, expect, it } from 'vitest';
import { aggregate } from './aggregate';
import type { ReportEvent } from './report-event';

describe('CA : tout ce qui est encaissé', () => {
  const events: ReportEvent[] = [
    { type: 'revenue', family: 'transcription', amount: 335.86 },
    { type: 'revenue', family: 'learning', amount: 109.4 },
    { type: 'refund', family: 'learning', amount: 162.78 },
    // Carte sans famille : seuls les jours de l'Apps Script en ont (Zapier « GalaxyConvert »).
    { type: 'gift_card', family: 'hub', product: 'GalaxyConvert', amount: 35.99 },
    { type: 'gift_card', family: 'learning', product: 'PianoGo', amount: 20 },
  ];
  const { hub, transcription, learning } = aggregate(events);

  it("compte une carte cadeau dans le CA de la famille de son produit", () => {
    expect(learning.revenue).toBe(129.4);
    expect(learning.giftCards).toStrictEqual({ count: 1, amount: 20 });
    expect(transcription.revenue).toBe(335.86);
  });

  it('compte au Hub, et seulement au Hub, une carte sans famille', () => {
    expect(hub.giftCards).toMatchObject({ count: 2, amount: 55.99 });
    expect(hub.revenue).toBe(501.25);
    expect(hub.net).toBe(338.47);
  });

  it('garde au Hub seul le remboursement d’une carte sans famille', () => {
    const refunded = aggregate([...events, { type: 'refund', family: 'hub', amount: 35.99 }]);
    expect(refunded.transcription.refunds).toBe(0);
    expect(refunded.learning.refunds).toBe(162.78);
    expect(refunded.hub.refunds).toBe(198.77);
    expect(refunded.hub.net).toBe(302.48);
  });
});

describe('clés venues des faits, homonymes du prototype', () => {
  it('compte une langue `__proto__` ou `constructor` comme une autre', () => {
    const { hub } = aggregate([
      { type: 'signup', family: 'hub', lang: '__proto__' },
      { type: 'signup', family: 'hub', lang: 'constructor' },
      { type: 'signup', family: 'hub', lang: 'constructor' },
    ]);
    expect(Object.entries(hub.signupsByLang)).toEqual([['__proto__', 1], ['constructor', 2]]);
    expect(Object.getPrototypeOf(hub.signupsByLang)).toBe(Object.prototype);
  });

  it('cumule une devise `__proto__` non convertie dans son propre compteur', () => {
    const { unconverted } = aggregate([
      { type: 'unconverted', family: 'learning', currency: '__proto__', amount: 5 },
      { type: 'unconverted', family: 'learning', currency: '__proto__', amount: -2 },
    ]);
    expect(Object.keys(unconverted)).toEqual(['__proto__']);
    expect(Object.getOwnPropertyDescriptor(unconverted, '__proto__')?.value).toMatchObject({ count: 2, amount: 3, refunds: 1 });
  });

  it.each(['constructor', 'toString', '__proto__'])('ignore un type d’événement %s, hérité du prototype', (type) => {
    expect(() => aggregate([{ type, family: 'hub' } as unknown as ReportEvent])).not.toThrow();
  });
});

describe('reprise d’une vente (montant négatif)', () => {
  it('déduit le montant d’un achat à l’unité sans compter une vente de plus', () => {
    const { hub } = aggregate([
      { type: 'revenue', family: 'transcription', kind: 'one_shot', amount: 20 },
      { type: 'revenue', family: 'transcription', kind: 'one_shot', amount: -20 },
    ]);
    expect(hub.oneShot).toMatchObject({ count: 1, amount: 0 });
  });

  it('déduit le montant d’une carte cadeau sans compter une carte de plus', () => {
    const { hub, learning } = aggregate([
      { type: 'gift_card', family: 'learning', product: 'PianoGo', amount: 20 },
      { type: 'gift_card', family: 'learning', product: 'PianoGo', amount: -20 },
    ]);
    expect(hub.giftCards).toMatchObject({ count: 1, amount: 0, byProduct: { PianoGo: 1 } });
    expect(learning.giftCards).toMatchObject({ count: 1, amount: 0 });
    expect(learning.revenue).toBe(0);
  });
});
