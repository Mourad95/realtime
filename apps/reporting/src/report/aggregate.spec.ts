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
