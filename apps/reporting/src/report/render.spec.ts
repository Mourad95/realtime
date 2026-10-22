import { describe, expect, it } from 'vitest';
import { aggregate } from './aggregate';
import { renderReport } from './render';
import { NBSP } from './render-format';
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
});
