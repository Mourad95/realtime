import { describe, expect, it } from 'vitest';
import { aggregate } from './aggregate';
import { renderReport } from './render';
import { NBSP, signalsList } from './render-format';
import type { ReportEvent } from './report-event';

const contexts = (events: ReportEvent[]) =>
  renderReport(aggregate(events), { dateLabel: '22/10/2026' })
    .blocks.filter((block) => block.type === 'context')
    .map((block) => JSON.stringify(block));

describe('rendu, hors portage de slack-report', () => {
  it('dit combien de notifications store sont restées sans compte, par store', () => {
    const lines = contexts([
      { type: 'orphan', family: 'learning', store: 'apple' },
      { type: 'orphan', family: 'learning', store: 'google' },
      { type: 'orphan', family: 'learning', store: 'google' },
    ]);
    expect(lines).toEqual([
      expect.stringContaining(`🔗 3 notifications store sans compte rattaché (🍏${NBSP}1 · 🤖${NBSP}2), comptées dans l'apprentissage`),
    ]);
  });

  it('au singulier pour une seule, rien sans orphelin', () => {
    expect(contexts([{ type: 'orphan', family: 'learning', store: 'apple' }])).toEqual([
      expect.stringContaining(`🔗 1 notification store sans compte rattaché (🍏${NBSP}1)`),
    ]);
    expect(contexts([])).toEqual([]);
  });

  it('une reprise seule du jour reste affichée dans chaque section, avec son CA négatif', () => {
    const { blocks } = renderReport(
      aggregate([
        { type: 'revenue', family: 'transcription', kind: 'one_shot', amount: -20 },
        { type: 'gift_card', family: 'transcription', product: 'PianoConvert', amount: -10 },
        { type: 'gift_card', family: 'learning', product: 'PianoGo', amount: -15 },
      ]),
      { dateLabel: '22/10/2026' },
    );
    const sectionAfter = (title: string) => JSON.stringify(blocks[blocks.findIndex((b) => JSON.stringify(b).includes(title)) + 1]);
    const hub = sectionAfter('🏠 Hub');
    expect(hub).toContain(`💶${NBSP}CA${NBSP}-45,00€`);
    expect(hub).toContain(`🪙${NBSP}*0* achat à l'unité (-20,00€)`);
    expect(hub).toContain(`🎁${NBSP}*0* carte cadeau (-25,00€)`);
    const transcription = sectionAfter('🎼 Transcription');
    expect(transcription).toContain(`💶${NBSP}CA${NBSP}-30,00€`);
    expect(transcription).toContain(`🎁${NBSP}*0* carte cadeau (-10,00€)`);
    const learning = sectionAfter('🎓 Apprentissage');
    expect(learning).toContain(`💶${NBSP}CA${NBSP}-15,00€`);
    expect(learning).toContain(`🎁${NBSP}*0* carte cadeau (-15,00€)`);
  });

  it('un remboursement non converti se déduit et se signale, même à solde nul ou négatif', () => {
    const usd = (amount: number): ReportEvent => ({ type: 'unconverted', family: 'learning', currency: 'USD', amount });
    expect(contexts([usd(9.99), usd(-9.99)])).toEqual([
      expect.stringContaining(`💱 2 montants non convertis, hors CA (devise sans taux) : 0,00${NBSP}USD (dont 1 remboursement déduit)`),
    ]);
    expect(contexts([usd(-9.99)])).toEqual([
      expect.stringContaining(`: -9,99${NBSP}USD (dont 1 remboursement déduit)`),
    ]);
  });
});

describe('signalsList', () => {
  it('un signal homonyme du prototype garde sa clé', () => {
    expect(signalsList({ constructor: 2, toString: 1 })).toBe(`2${NBSP}constructor · 1${NBSP}toString`);
  });
});
