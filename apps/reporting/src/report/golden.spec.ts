import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { type Aggregate, aggregate } from './aggregate';
import { renderReport } from './render';
import { fmtAmount, NBSP } from './render-format';
import type { ReportEvent } from './report-event';

/**
 * Écart voulu du Block Kit, appliqué à la sortie de l'Apps Script pour que `generate.cjs`
 * puisse régénérer les cas : le Résumé ajoute « → CA net » les jours de remboursement.
 */
function withNetInSummary(payload: unknown, { hub }: Aggregate): unknown {
  if (hub.refunds <= 0) return payload;
  const total = `💶${NBSP}CA total${NBSP}${fmtAmount(hub.revenue)}`;
  const text = JSON.stringify(payload);
  expect(text).toContain(total);
  return JSON.parse(text.replace(total, `${total} → CA${NBSP}net${NBSP}${fmtAmount(hub.net)}`));
}

/** Sorties de l'Apps Script `slack-report` (`generate.cjs`) : le portage doit les reproduire. */
interface Golden {
  dateLabel: string;
  dashboardUrl?: string;
  events: ReportEvent[];
  agg: unknown;
  payload: unknown;
}

const DIR = join(__dirname, '../../test/fixtures/golden');
const CASES = readdirSync(DIR)
  .filter((file) => file.endsWith('.json'))
  .map((file) => [file, JSON.parse(readFileSync(join(DIR, file), 'utf8')) as Golden] as const);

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

  describe.each(CASES)('%s', (_file, golden) => {
    const agg = aggregate(golden.events);

    it("donne le même agrégat que l'Apps Script", () => {
      // Les orphelins n'ont pas de message dans le fil : l'Apps Script ne les compte pas.
      const { orphans, ...ported } = agg;
      expect(orphans).toStrictEqual({ apple: 0, google: 0 });
      expect(ported).toStrictEqual(golden.agg);
    });

    it("donne le même Block Kit au caractère près, hors l'écart voulu du Résumé", () => {
      const options = { dateLabel: golden.dateLabel, dashboardUrl: golden.dashboardUrl };
      expect(renderReport(agg, options)).toStrictEqual(withNetInSummary(golden.payload, agg));
    });
  });
});

// L'écart du Résumé se dérive de l'agrégat : ses valeurs sont tenues ici en dur, relevées sur
// le bloc Hub des sorties de l'Apps Script (« → CA net »).
describe('CA net du Résumé', () => {
  const golden: Record<string, Golden> = Object.fromEntries(CASES);
  it.each([
    ['2026-09-02.json', '386,69€', '338,69€'],
    ['synthetic.json', '14,79€', '3,80€'],
  ])('%s : CA total %s → CA net %s', (file, total, net) => {
    const { events, dateLabel } = golden[file];
    const text = JSON.stringify(renderReport(aggregate(events), { dateLabel }));
    expect(text).toContain(`💶${NBSP}CA total${NBSP}${total} → CA${NBSP}net${NBSP}${net}`);
  });
});
