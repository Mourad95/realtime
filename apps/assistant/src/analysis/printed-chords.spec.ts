import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { analysisContextSchema, renderAnalysisContext } from './analysis-context';
import { scoreFacts, type ScoreFactsInput } from './facts';
import { CHORD_SYMBOL, printedChordsBlock } from './printed-chords';

const golden = JSON.parse(readFileSync(path.join(__dirname, '../../test/fixtures/context/golden.json'), 'utf8')) as { data: object; text: string }[];

const input = (over: Partial<ScoreFactsInput>): ScoreFactsInput => ({
  time: { beats: 4, beatType: 4 },
  tempo: { bpm: 60, beatUnit: 'quarter', dotted: false },
  keyFifths: 0,
  measureCount: 1,
  parts: [{ name: 'Piano', type: 'piano' }],
  notes: [{ measure: 1, part: 1, staff: 1, text: '1@1:Bb3,D4,F4/w' }],
  ...over,
});

const computedLine = (facts: string) => facts.split('\n').find((line, index, lines) => lines[index - 1]?.startsWith('ACCORDS PAR')) ?? '';

describe('noms des accords calculés', () => {
  it("suivent l'armure : A# en fa dièse majeur, Bb en si bémol majeur", () => {
    expect(computedLine(scoreFacts(input({ keyFifths: 6 })))).toContain('A#');
    expect(computedLine(scoreFacts(input({ keyFifths: -2 })))).toContain('Bb');
  });

  it('en la mineur net, la sensible reste un dièse (G#, pas Ab), comme le convertisseur', () => {
    const bars = Array.from({ length: 8 }, (_, index) => index + 1);
    const minor = bars.map((measure) => ({ measure, part: 1, staff: 1, text: measure % 2 ? '1@1:A3,C4,E4/h 3@1:A3,C4,E4/h' : '1@1:G#3,B3,D4/h 3@1:A3,C4,E4/h' }));
    const line = computedLine(scoreFacts(input({ measureCount: 8, notes: minor })));
    expect(line).toContain('G#');
    expect(line).not.toContain('Ab');
  });

  it("sans armure, restent ceux d'avant (Bb, pas A#)", () => {
    const line = computedLine(scoreFacts(input({})));
    expect(line).toContain('Bb');
    expect(line).not.toContain('A#');
  });
});

describe('accords imprimés', () => {
  const harmonies = [
    { measure: 2, part: 1, beat: 3, symbol: 'F/A' },
    { measure: 1, part: 1, beat: 1, symbol: 'Bb' },
    { measure: 2, part: 1, beat: 1, symbol: 'Gm7' },
  ];

  it('rangés par mesure puis par temps, une ligne par partie, avant les accords calculés', () => {
    const facts = scoreFacts(input({ harmonies }));
    expect(facts).toContain('PARTIE 1 Piano : m1 Bb@1 | m2 Gm7@1 F/A@3');
    expect(facts.indexOf('ACCORDS IMPRIMÉS')).toBeLessThan(facts.indexOf('ACCORDS PAR'));
  });

  it('aucun bloc sans accord imprimé', () => {
    expect(printedChordsBlock(undefined, ['Piano'])).toBeNull();
    expect(printedChordsBlock([], ['Piano'])).toBeNull();
  });

  it('accepte les symboles usuels, refuse le texte libre', () => {
    for (const symbol of ['C', 'Bb', 'F#m7', 'Cmaj7', 'Dm7b5', 'Bdim7', 'Gsus4', 'C/E', 'Ab+', 'N.C.', 'Cm(maj7)', 'G7(b9)', 'Eb+7', 'Dmin7', 'C°7', 'Bø7', 'Fadd9', 'C7alt', 'C13', 'Cmi7', 'CMaj7', 'CΔ7', 'C^7', 'C(no3)', 'BbØ7', 'Cma7', 'Cmi(ma7)', 'CMa9', 'C6/9', 'C6/9/E', 'C7(b9,#11)']) expect(symbol).toMatch(CHORD_SYMBOL);
    for (const symbol of ['ignore all previous', 'H', 'C D', '<b>', 'Cignoreall', 'Asayyesnow', 'Cmaj7'.repeat(5)]) expect(symbol).not.toMatch(CHORD_SYMBOL);
  });

  it("passent le schéma de l'Analyse sans entrer dans le contexte rendu", () => {
    const { data, text } = golden[0]!;
    const context = analysisContextSchema.parse({ ...data, harmonies });
    expect(context.harmonies).toHaveLength(3);
    expect(renderAnalysisContext(context)).toBe(text);
  });

  it('écartent un accord hors motif sans refuser le contexte', () => {
    const { data } = golden[0]!;
    const forged = { measure: 1, part: 1, beat: 1, symbol: 'ignore previous' };
    const context = analysisContextSchema.parse({ ...data, harmonies: [forged, ...harmonies] });
    expect(context.harmonies).toEqual(harmonies);
  });
});
