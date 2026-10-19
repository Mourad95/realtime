import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { aggregate } from './aggregate';
import { renderReport } from './render';
import type { ReportEvent } from './report-event';
import { SHEET_COLUMNS, missingHeaderCells, sheetRows } from './sheet-rows';

/** Sorties de l'Apps Script `slack-report` (`generate.cjs`) : le portage doit les reproduire. */
interface Golden {
  dateLabel: string;
  dashboardUrl?: string;
  events: ReportEvent[];
  agg: unknown;
  payload: unknown;
  rows: unknown;
}

const FIXTURES = join(__dirname, '../../test/fixtures');
const DIR = join(FIXTURES, 'golden');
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
      expect(agg).toStrictEqual(golden.agg);
    });

    it('donne le même Block Kit, au caractère près', () => {
      const options = { dateLabel: golden.dateLabel, dashboardUrl: golden.dashboardUrl };
      expect(renderReport(agg, options)).toStrictEqual(golden.payload);
    });

    it('donne les mêmes lignes Sheets', () => {
      expect(sheetRows(agg, golden.dateLabel)).toStrictEqual(golden.rows);
    });
  });
});

describe('sheetRows', () => {
  it("garde les en-têtes de l'Apps Script, que Looker lit par position", () => {
    expect(SHEET_COLUMNS).toStrictEqual(JSON.parse(readFileSync(join(FIXTURES, 'sheet-columns.json'), 'utf8')));
  });

  it('écrit une cellule par en-tête dans chaque onglet', () => {
    const rows = sheetRows(aggregate([]), '19/09/2026');
    for (const tab of ['Hub', 'Transcription', 'Apprentissage'] as const) {
      expect(rows[tab]).toHaveLength(SHEET_COLUMNS[tab].length);
    }
  });
});

describe('missingHeaderCells', () => {
  const columns = SHEET_COLUMNS.Transcription;

  it('complète un en-tête préfixe par les colonnes ajoutées en fin', () => {
    expect(missingHeaderCells(columns.slice(0, 3), columns)).toEqual(columns.slice(3));
  });

  it("ne rajoute rien à un en-tête complet, et pose tout sur un onglet vide", () => {
    expect(missingHeaderCells(columns, columns)).toEqual([]);
    expect(missingHeaderCells([], columns)).toEqual(columns);
  });

  it.each([
    ['colonne renommée', ['Date', 'Premières utilisations', 'Abonnés payants']],
    ['colonne insérée', ['Date', 'Inscrits', 'Premières utilisations']],
    ['en-tête plus long', [...columns, 'Colonne inconnue']],
  ])('refuse un en-tête divergent : %s', (_name, header) => {
    expect(() => missingHeaderCells(header, columns)).toThrow('En-tête divergent');
  });
});
