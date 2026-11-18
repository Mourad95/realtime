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

  it("la batterie sans note envoyée : aucune note, rien d'inventé", () => {
    const facts = scoreFacts(input({ parts: [{ name: 'Batterie', type: 'drums' }] }));
    expect(facts).toBe('PARTIE 1 Batterie (drums) : aucune note envoyée.');
  });

  it('la batterie : coups par élément, marques, éléments hors kit nommés ; ni tonalité, ni accord', () => {
    const notes = [
      { measure: 1, part: 1, staff: 1, text: '1@1:kick,hh/e 2@1.5:hh/e 3@2:snare_accent/e 4@2.5:hh/e 5@3:kick,hh/e 6@3.5:snare_ghost/e 7@4:snare_accent_flam/q' },
      { measure: 2, part: 1, staff: 1, text: '1@1:kick,gm57~/q 2@2:gm57/q 3@3:snare_roll/h' },
    ];
    const facts = scoreFacts(input({ parts: [{ name: 'Batterie', type: 'drums' }], notes }));
    expect(facts).toContain('PARTIE 1 Batterie (drums) — batterie : 12 coup(s) ; pièces jouées : hh 4, snare 4, kick 3, gm57 (Crash Cymbal 2) 1');
    expect(facts).toContain('densité : médiane 9 coups par mesure jouée, mesures les plus chargées : m1 (9), m2 (3)');
    expect(facts).toContain('Marques : accents 2 (snare 2 ; m1) ; ghost notes 1 (snare 1 ; m1) ; flams 1 (snare 1 ; m1) ; roulements 1 (snare 1 ; m2).');
    expect(facts).not.toContain('TONALITÉ');
    expect(facts).not.toContain('ACCORDS');
    expect(facts).not.toContain('CONDUITE DES VOIX');
  });

  it("une liaison de batterie ne couvre que la frappe qui commence à sa fin : le coup d'une autre voix compte", () => {
    // hh lié en noire (fin au temps 2, sans suite) et hh croche d'une autre voix au même instant : deux frappes.
    const notes = [{ measure: 1, part: 1, staff: 1, text: '1@1:hh~/q+hh/e 2@1.5:snare/e' }];
    const facts = scoreFacts(input({ parts: [{ name: 'Batterie', type: 'drums' }], notes }));
    expect(facts).toContain('batterie : 3 coup(s) ; pièces jouées : hh 2, snare 1');
  });

  it("une liaison de batterie ne prend que sa suite : une frappe d'une autre voix avant sa fin, ou deux mesures plus loin, compte", () => {
    // hh lié en noire et hh croche d'une autre voix au temps 1.5, avant la fin de la liaison ; un hh lié sans suite en m2
    // et un hh en m4.
    const notes = [
      { measure: 1, part: 1, staff: 1, text: '1@1:hh~/q+hh/e 2@1.5:hh/e 3@2:hh/q' },
      { measure: 2, part: 1, staff: 1, text: '1@4:hh~/q' },
      { measure: 4, part: 1, staff: 1, text: '1@1:hh/q' },
    ];
    const facts = scoreFacts(input({ parts: [{ name: 'Batterie', type: 'drums' }], notes }));
    expect(facts).toContain('batterie : 5 coup(s) ; pièces jouées : hh 5');
  });

  it.each([
    // Croche de triolet liée : durée écrite à 2 décimales (0.33), temps de la suite à 3 (1.333), comme le front.
    ['en triolet', [{ measure: 1, part: 1, staff: 1, text: '1@1:crash~/0.33 2@1.333:crash/0.33 3@1.667:snare/0.33' }]],
    ['par-dessus la barre', [{ measure: 1, part: 1, staff: 1, text: '1@4:crash~/q' }, { measure: 2, part: 1, staff: 1, text: '1@1:crash/q 2@2:snare/q' }]],
    // Anacrouse d'un temps en 4/4 : la liaison finit au temps 2 d'une mesure nominale, sa suite est au temps 1 de la m2.
    ['depuis une anacrouse', [{ measure: 1, part: 1, staff: 1, text: '1@1:crash~/q' }, { measure: 2, part: 1, staff: 1, text: '1@1:crash/q 2@2:snare/q' }]],
  ])('la suite d’une liaison de batterie %s ne compte pas comme un coup', (_, notes) => {
    const facts = scoreFacts(input({ parts: [{ name: 'Batterie', type: 'drums' }], notes }));
    expect(facts).toContain('batterie : 2 coup(s) ; pièces jouées : crash 1, snare 1');
  });

  it("la batterie sort de la tonalité et des accords d'une partition avec d'autres parties", () => {
    const drums = C_MAJOR_BARS.map((bar) => ({ ...bar, part: 2, text: '1@1:kick,crash/q 2@2:snare/q 3@3:kick/q 4@4:snare/q' }));
    const facts = scoreFacts(input({ parts: [{ name: 'Piano', type: 'piano' }, { name: 'Batterie', type: 'drums' }], notes: [...C_MAJOR_BARS, ...drums] }));
    const alone = scoreFacts(input({ parts: [{ name: 'Piano', type: 'piano' }, { name: 'Batterie', type: 'drums' }], notes: C_MAJOR_BARS }));
    const head = (text: string) => text.split('\n').filter((line) => !line.startsWith('PARTIE 2'));
    expect(head(facts)).toEqual(head(alone).map((line) => line));
    expect(facts).toContain('PARTIE 2 Batterie (drums) — batterie : 20 coup(s)');
  });

  it('une partie en tablature : frettes déduites de la corde, de l’accordage et du capo', () => {
    const tab = { mode: 'both', tuning: 'gstd', capo: 0 };
    const notes = [
      { measure: 1, part: 1, staff: 1, text: '1@1:E2s6,B3s2,E4s1/h 2@3:G3s3/h' },
      { measure: 2, part: 1, staff: 1, text: '1@1:A2s5,E3s4,A3s3,C#4s2,E4s1/w' },
      { measure: 3, part: 1, staff: 1, text: '1@1:G4s1/h 2@3:C5s1/h' },
      { measure: 4, part: 1, staff: 1, text: '1@1:A4s3/h 2@3:C3s1/h' },
    ];
    const facts = scoreFacts(input({ parts: [{ name: 'Guitare', type: 'guitar', tab }], notes }));
    expect(facts).toContain(
      '  Tablature (accordage gstd, capo 0, frettes calculées par le service) : frette la plus haute 14 (m4) ; 6 note(s) à vide ; positions (frette frettée la plus basse de chaque attaque) : médiane 8, de 2 à 14 ; 2 changement(s) de 5 frettes ou plus : m3 (3→8), m4 (8→14) ; plus grand écart dans un accord : 0 frette(s) (m2) ; 1 note(s) hors de 0 à 22 sur leur corde (m4).',
    );
    expect(scoreFacts(input({ parts: [{ name: 'Guitare', type: 'guitar', tab: { ...tab, capo: 2 } }], notes }))).toContain('frette la plus haute 12 (m4)');
    expect(scoreFacts(input({ parts: [{ name: 'Guitare', type: 'guitar', tab: { ...tab, mode: 'staff' } }], notes }))).not.toContain('Tablature');
    expect(scoreFacts(input({ parts: [{ name: 'Guitare', type: 'guitar', tab: { ...tab, tuning: '64,59,55,50,45,40' } }], notes }))).toContain('Tablature (accordage personnalisé, capo 0');
  });

  it('les cordes du golden du front donnent des frettes jouables en accordage standard', () => {
    for (const { case: name, entries } of GOLDEN.filter(({ entries }) => entries.some(({ text }) => /\ds\d/.test(text)))) {
      const parts = Array.from({ length: Math.max(...entries.map(({ part }) => part)) }, () => ({ name, type: 'guitar', tab: { mode: 'both', tuning: 'gstd', capo: 0 } }));
      const facts = scoreFacts(input({ parts, notes: entries, measureCount: Math.max(...entries.map(({ measure }) => measure)) }));
      expect(facts).toContain('Tablature (accordage gstd');
      expect(facts).not.toContain('hors de 0 à 22');
    }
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
