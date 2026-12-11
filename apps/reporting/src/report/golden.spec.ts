import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { type Aggregate, aggregate } from './aggregate';
import { renderReport } from './render';
import { NBSP } from './render-format';
import type { ReportEvent } from './report-event';

/**
 * Sorties de l'Apps Script `slack-report` (`generate.cjs`) : l'agrégat doit les reproduire.
 * Leur `payload` (le texte Block Kit de l'Apps Script) n'est plus comparé depuis la
 * nouvelle mise en forme du 2026-12 ; il reste dans la fixture pour l'historique.
 */
interface Golden {
  dateLabel: string;
  dashboardUrl?: string;
  events: ReportEvent[];
  agg: unknown;
}

const round2 = (x: number) => Math.round(x * 100) / 100;

/**
 * Écart voulu de l'agrégat : l'Apps Script tenait les cartes cadeaux hors du CA, le portage
 * les y compte (`aggregate.ts`, `addGiftCard`).
 */
function withGiftCardsInRevenue(golden: Golden): unknown {
  const agg = structuredClone(golden.agg) as Omit<Aggregate, 'orphans' | 'sameDayActive'>;
  const { hub, transcription: t, learning: l } = agg;
  if (hub.giftCards.amount === 0) return agg;
  t.revenue = round2(t.revenue + t.giftCards.amount);
  l.revenue = round2(l.revenue + l.giftCards.amount);
  hub.revenue = round2(hub.revenue + hub.giftCards.amount);
  hub.net = round2(hub.revenue - hub.refunds);
  return agg;
}

const DIR = join(__dirname, '../../test/fixtures/golden');
const CASES = readdirSync(DIR)
  .filter((file) => file.endsWith('.json'))
  .map((file) => [file, JSON.parse(readFileSync(join(DIR, file), 'utf8')) as Golden] as const);

/** « 02/09/2026 » → « 2026-09-02 ». */
const isoDay = (label: string) => label.split('/').reverse().join('-');

describe('portage de slack-report (tests dorés)', () => {
  it('couvre trois jours réels, un cas synthétique, un jour vide et chaque signal au singulier', () => {
    expect(CASES.map(([file]) => file)).toEqual([
      '2026-09-02.json',
      '2026-09-09.json',
      '2026-09-15.json',
      'empty.json',
      'signals-singular.json',
      'synthetic.json',
    ]);
  });

  describe.each(CASES)('%s', (file, golden) => {
    const agg = aggregate(golden.events);

    it("donne le même agrégat que l'Apps Script, hors l'écart voulu des cartes cadeaux", () => {
      // Orphelins, actifs du jour et nombre de remboursements n'existaient pas dans l'Apps Script ; ses événements n'ont pas de compte.
      const { orphans, sameDayActive, refundCount, ...ported } = agg;
      expect(orphans).toStrictEqual({ apple: 0, google: 0 });
      expect(sameDayActive).toStrictEqual({ transcription: 0, learning: 0, hub: 0 });
      expect(refundCount.hub).toBe(golden.events.filter((event) => event.type === 'refund' && event.amount > 0).length);
      expect(ported).toStrictEqual(withGiftCardsInRevenue(golden));
    });

    it('rend le Block Kit enregistré dans test/fixtures/golden/render/', async () => {
      const rendered = renderReport(agg, { day: isoDay(golden.dateLabel), dashboardUrl: golden.dashboardUrl });
      await expect(`${JSON.stringify(rendered, null, 1)}\n`).toMatchFileSnapshot(join(DIR, 'render', file));
    });
  });
});

const cellsOf = (rendered: ReturnType<typeof renderReport>, label: string) =>
  rendered.blocks
    .flatMap((block) => (block.type === 'container' ? block.child_blocks : [block]))
    .flatMap((block) => (block.type === 'table' ? block.rows : []))
    .find((row) => row[0].text === label)
    ?.map((cell) => cell.text);

// Valeurs tenues en dur. 2026-09-02 : bloc Hub de l'Apps Script (« → CA net »). Synthétique :
// 14,79 € + 65 € de cartes cadeaux, moins 10,99 € de remboursements.
describe('Encaissé brut et net du Hub (CA et CA net de l’Apps Script)', () => {
  const golden: Record<string, Golden> = Object.fromEntries(CASES);
  it.each([
    ['2026-09-02.json', '386,69', '338,69'],
    ['synthetic.json', '79,79', '68,80'],
  ])('%s : brut %s, net %s', (file, total, net) => {
    const rendered = renderReport(aggregate(golden[file].events), { day: isoDay(golden[file].dateLabel) });
    expect(cellsOf(rendered, 'Encaissé brut')?.[1]).toBe(`${total}${NBSP}€`);
    expect(cellsOf(rendered, 'Encaissé net')?.[1]).toBe(`${net}${NBSP}€`);
  });
});
