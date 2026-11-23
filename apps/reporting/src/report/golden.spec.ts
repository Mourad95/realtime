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

const round2 = (x: number) => Math.round(x * 100) / 100;
const caLine = (amount: number) => `💶${NBSP}CA${NBSP}${fmtAmount(amount)}`;

/** Remplace chaque texte après le précédent : les blocs Hub, Transcription, Apprentissage, Résumé se suivent. */
function replaceInOrder(text: string, pairs: readonly (readonly [string, string])[]): string {
  let cursor = 0;
  for (const [from, to] of pairs) {
    const at = text.indexOf(from, cursor);
    expect(text.slice(cursor)).toContain(from);
    text = text.slice(0, at) + to + text.slice(at + from.length);
    cursor = at + to.length;
  }
  return text;
}

/**
 * Écart voulu de l'agrégat et du Block Kit : l'Apps Script tenait les cartes cadeaux hors
 * du CA, le portage les y compte (`aggregate.ts`, `addGiftCard`).
 */
function withGiftCardsInRevenue(golden: Golden): Pick<Golden, 'agg' | 'payload'> {
  const agg = structuredClone(golden.agg) as Omit<Aggregate, 'orphans'>;
  const { hub, transcription: t, learning: l } = agg;
  if (hub.giftCards.amount === 0) return golden;
  const before = { hub: hub.revenue, net: hub.net, t: t.revenue, l: l.revenue };
  t.revenue = round2(t.revenue + t.giftCards.amount);
  l.revenue = round2(l.revenue + l.giftCards.amount);
  hub.revenue = round2(hub.revenue + hub.giftCards.amount);
  hub.net = round2(hub.revenue - hub.refunds);
  const net = (amount: number) => `CA${NBSP}net${NBSP}${fmtAmount(amount)}`;
  const total = (amount: number) => `CA total${NBSP}${fmtAmount(amount)}`;
  // `render.ts` omet la ligne CA quand elle vaut 0 (il faudrait l'insérer : non géré) et la
  // ligne CA net quand il n'y a pas de remboursement.
  const caPair = (from: number, to: number) => {
    if (from === to) return [];
    if (from <= 0) throw new Error(`jour doré sans ligne CA avant les cartes cadeaux : ${caLine(to)} à insérer`);
    return [[caLine(from), caLine(to)] as const];
  };
  const payload = replaceInOrder(JSON.stringify(golden.payload), [
    ...caPair(before.hub, hub.revenue),
    ...(hub.refunds > 0 ? [[net(before.net), net(hub.net)] as const] : []),
    ...caPair(before.t, t.revenue),
    ...caPair(before.l, l.revenue),
    [total(before.hub), total(hub.revenue)],
  ]);
  return { agg, payload: JSON.parse(payload) };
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

    it("donne le même agrégat que l'Apps Script, hors l'écart voulu des cartes cadeaux", () => {
      // Les orphelins n'ont pas de message dans le fil : l'Apps Script ne les compte pas.
      const { orphans, ...ported } = agg;
      expect(orphans).toStrictEqual({ apple: 0, google: 0 });
      expect(ported).toStrictEqual(withGiftCardsInRevenue(golden).agg);
    });

    it('donne le même Block Kit au caractère près, hors les écarts voulus', () => {
      const options = { dateLabel: golden.dateLabel, dashboardUrl: golden.dashboardUrl };
      const expected = withNetInSummary(withGiftCardsInRevenue(golden).payload, agg);
      expect(renderReport(agg, options)).toStrictEqual(expected);
    });
  });
});

// Les écarts se dérivent de l'agrégat : leurs valeurs sont tenues ici en dur. 2026-09-02 : bloc
// Hub de l'Apps Script (« → CA net »). Synthétique : 14,79 € + 65 € de cartes cadeaux, moins
// 10,99 € de remboursements.
describe('CA net du Résumé', () => {
  const golden: Record<string, Golden> = Object.fromEntries(CASES);
  it.each([
    ['2026-09-02.json', '386,69€', '338,69€'],
    ['synthetic.json', '79,79€', '68,80€'],
  ])('%s : CA total %s → CA net %s', (file, total, net) => {
    const { events, dateLabel } = golden[file];
    const text = JSON.stringify(renderReport(aggregate(events), { dateLabel }));
    expect(text).toContain(`💶${NBSP}CA total${NBSP}${total} → CA${NBSP}net${NBSP}${net}`);
  });
});
