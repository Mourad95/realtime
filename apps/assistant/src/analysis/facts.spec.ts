import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { scoreFacts, type ScoreFactsInput } from './facts';

type Golden = { case: string; entries: { measure: number; part: number; staff: number; text: string }[] }[];
const GOLDEN = JSON.parse(readFileSync(join(__dirname, '../../test/fixtures/context/notation-golden.json'), 'utf8')) as Golden;

const HEADER = { time: { beats: 4, beatType: 4 }, tempo: { bpm: 60, beatUnit: 'quarter', dotted: false } };

const input = (over: Partial<ScoreFactsInput>): ScoreFactsInput => ({
  ...HEADER,
  keyFifths: 0,
  measureCount: 4,
  parts: [{ name: 'Piano', type: 'piano' }],
  notes: [],
  ...over,
});

const C_MAJOR_BARS = [
  { measure: 1, part: 1, staff: 1, text: '1@1:C4,E4,G4/h 2@3:E4/q 3@4:G4/q' },
  { measure: 2, part: 1, staff: 1, text: '1@1:F4,A4,C5/h 2@3:A4/q 3@4:F4/q' },
  { measure: 3, part: 1, staff: 1, text: '1@1:G4,B4,D5/h 2@3:B4/q 3@4:D5/q' },
  { measure: 4, part: 1, staff: 1, text: '1@1:C4,E4,G4/w' },
];

describe('scoreFacts', () => {
  it('sans note : seulement les parties, aucune tonalité ni artefact inventés', () => {
    const facts = scoreFacts(input({}));
    expect(facts).toBe('PARTIE 1 Piano (piano) : aucune note envoyée.');
  });

  it("nomme la tonalité la plus probable quand l'écart est net, avec l'armure et la sensible", () => {
    const facts = scoreFacts(input({ notes: C_MAJOR_BARS }));
    expect(facts).toContain('TONALITÉ — armure : do majeur ou la mineur.');
    expect(facts).toContain('la plus probable : do majeur');
    expect(facts).toContain('Sensible de la mineur (G#) : aucune');
    expect(facts).toContain('Note la plus grave de la première mesure jouée : C4 ; de la dernière : C4.');
  });

  it("dit la tonalité ambiguë quand l'histogramme ne départage pas", () => {
    const chromatic = ['C', 'C#', 'D', 'Eb', 'E', 'F', 'F#', 'G', 'Ab', 'A', 'Bb', 'B'].map((name, index) => `${index + 1}@${(index % 4) + 1}:${name}4/q`);
    const notes = [0, 1, 2].map((bar) => ({ measure: bar + 1, part: 1, staff: 1, text: chromatic.slice(bar * 4, bar * 4 + 4).map((note, index) => note.replace(/^\d+@\d/, `${index + 1}@${index + 1}`)).join(' ') }));
    expect(scoreFacts(input({ notes }))).toContain('tonalité ambiguë');
  });

  it("relève les notes hors armure dans l'orthographe de la partition", () => {
    const notes = [{ measure: 1, part: 1, staff: 1, text: '1@1:C4/q 2@2:F#4/q 3@3:Bb4/q 4@4:C5/q' }];
    expect(scoreFacts(input({ notes }))).toContain('Notes hors armure : 2 (F#4 m1, Bb4 m1).');
  });

  it("donne en demi-tons l'écart à l'étendue sourcée, sans inventer d'étendue", () => {
    const notes = [{ measure: 1, part: 1, staff: 1, text: '1@1:D3/q 2@2:G3/q 3@3:A3/q 4@4:B3/q' }];
    const violin = scoreFacts(input({ parts: [{ name: 'Violon', type: 'violin' }], notes }));
    expect(violin).toContain('PARTIE 1 Violon (violon)');
    expect(violin).toContain('5 demi-ton(s) sous G3');
    const voice = scoreFacts(input({ parts: [{ name: 'Chant', type: 'voice' }], notes }));
    expect(voice).not.toContain('étendue');
  });

  it("la batterie n'a ni hauteur, ni tonalité, ni accord", () => {
    const facts = scoreFacts(input({ parts: [{ name: 'Batterie', type: 'drums' }] }));
    expect(facts).toBe('PARTIE 1 Batterie (drums) : batterie, pas de hauteur ; ses notes ne sont pas dans le contexte, seule sa présence est connue.');
  });

  it("une ligne seule n'écrit aucun accord", () => {
    const notes = [{ measure: 1, part: 1, staff: 1, text: '1@1:C5/q 2@2:D5/q 3@3:E5/q 4@4:G5/q' }];
    const facts = scoreFacts(input({ parts: [{ name: 'Flûte', type: 'flute' }], notes }));
    expect(facts).toContain('ACCORDS — ligne seule, aucun accord écrit');
    expect(facts).toContain('Souffle');
  });

  it('marque une mesure coupée au plafond comme incomplète', () => {
    const notes = [{ measure: 3, part: 1, staff: 1, text: '1@1:C4/q 2@2:D4/q …' }];
    expect(scoreFacts(input({ notes }))).toContain('Incomplet : mesure(s) coupée(s) au plafond de la notation, notes au-delà non lues : m3.');
  });

  it('borne les faits à la fenêtre envoyée et le dit', () => {
    const facts = scoreFacts(input({ measureCount: 120, notesWindow: { fromMeasure: 1, toMeasure: 4 }, notes: C_MAJOR_BARS }));
    expect(facts.split('\n')[0]).toBe('FENÊTRE — faits calculés sur les mesures 1 à 4 seulement, sur 120 : le dire si la question porte sur tout le morceau.');
  });

  it('une fenêtre vide le dit en premier fait', () => {
    const facts = scoreFacts(input({ measureCount: 120, notesWindow: { fromMeasure: 7, toMeasure: 6 }, notes: [] }));
    expect(facts.split('\n')[0]).toBe('FENÊTRE — aucune note envoyée : la mesure 7 dépasse seule le plafond, sur 120 : le dire, ne rien déduire des notes.');
  });

  it('relève les quintes parallèles des voix extrêmes et le croisement des mains', () => {
    const notes = [
      { measure: 1, part: 1, staff: 1, text: '1@1:G4/q 2@2:A4/q' },
      { measure: 1, part: 1, staff: 2, text: '1@1:C4/q 2@2:D4/q' },
      { measure: 2, part: 1, staff: 1, text: '1@1:E4/h' },
      { measure: 2, part: 1, staff: 2, text: '1@1:C3/q 2@2:G4/q' },
    ];
    const facts = scoreFacts(input({ notes }));
    expect(facts).toContain('quintes/octaves parallèles consécutives : 1 (m1 quintes C4-G4→D4-A4)');
    expect(facts).toContain('croisements main gauche au-dessus de la main droite : 1 mesure(s) (m2)');
    expect(facts).toContain("pas des fautes d'école");
  });

  it('relève une note isolée très brève et une figure au-delà de 16 attaques par seconde', () => {
    const fast = Array.from({ length: 16 }, (_, index) => `${index + 1}@${1 + index * 0.25}:C5/s`).join(' ');
    const notes = [
      { measure: 1, part: 1, staff: 1, text: '1@1:C4/h 2@3:E4/q 3@4.5:G6/t' },
      { measure: 3, part: 1, staff: 1, text: fast },
    ];
    const facts = scoreFacts(input({ notes, tempo: { bpm: 300, beatUnit: 'quarter', dotted: false } }));
    expect(facts).toMatch(/notes isolées très brèves[^;]*: m1/);
    expect(facts).toMatch(/figures au-delà de 16 attaques par seconde sur une portée : m3 s1 20\.0\/s/);
  });

  it.each(GOLDEN)('tient sur le golden du front, sans lever ni rendre de NaN : $case', ({ entries }) => {
    const measureCount = Math.max(...entries.map((entry) => entry.measure));
    const parts = [...new Set(entries.map((entry) => entry.part))].map((part) => ({ name: `P${part}`, type: 'piano' }));
    const facts = scoreFacts(input({ measureCount, parts, notes: entries }));
    expect(facts).not.toMatch(/NaN|undefined|Infinity/);
    expect(facts).toContain('PARTIE 1');
  });
});
