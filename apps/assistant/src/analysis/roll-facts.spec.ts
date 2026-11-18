import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { rollFacts, type RollFactsInput } from './roll-facts';

type Golden = { case: string; entries: { track: number; bar: number; text: string }[] }[];
const GOLDEN = JSON.parse(readFileSync(join(__dirname, '../../test/fixtures/context/roll-notation-golden.json'), 'utf8')) as Golden;

const input = (over: Partial<RollFactsInput>): RollFactsInput => ({
  bars: 4,
  meters: [{ bar: 1, num: 4, den: 4 }],
  tempos: [{ bar: 1, bpm: 120 }],
  tracks: [{ name: 'Piano', instrument: 'gm-0' }],
  notes: [],
  ...over,
});

/** Fa majeur, en dièses comme le MIDI : le si bémol s'écrit `A#`. */
const F_MAJOR = [
  { track: 1, bar: 1, text: '@1:F3/1~70 @1:A3/1~70 @1:C4/1~70 @2:F4/1~70 @3:A4/1~70 @4:C5/1~70' },
  { track: 1, bar: 2, text: '@1:A#3/1~70 @1:D4/1~70 @1:F4/1~70 @2:A#4/1~70 @3:D5/1~70 @4:F5/1~70' },
  { track: 1, bar: 3, text: '@1:C4/1~70 @1:E4/1~70 @1:G4/1~70 @2:A#4/1~70 @3:C5/1~70 @4:E5/1~70' },
  { track: 1, bar: 4, text: '@1:F3/4~70 @1:A3/4~70 @1:C4/4~70 @1:F4/4~70' },
];

describe('rollFacts', () => {
  it('dit la tonalité estimée, jamais lue, et réorthographie les notes selon elle', () => {
    const facts = rollFacts(input({ notes: F_MAJOR }));
    expect(facts).toContain("TONALITÉ ESTIMÉE — un MIDI n'a pas d'armure");
    expect(facts).toContain('la plus probable : fa majeur');
    expect(facts).toContain('orthographiées selon fa majeur');
    expect(facts).toContain('Bb');
    expect(facts).not.toContain('A#');
    expect(facts).toContain('Notes hors tonalité estimée (fa majeur) : 0.');
  });

  it("garde les dièses du MIDI quand la tonalité est ambiguë, sans relever de notes hors tonalité", () => {
    const chromatic = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
    const notes = [0, 1, 2].map((bar) => ({ track: 1, bar: bar + 1, text: chromatic.slice(bar * 4, bar * 4 + 4).map((name, index) => `@${index + 1}:${name}4/1~70`).join(' ') }));
    const facts = rollFacts(input({ notes }));
    expect(facts).toContain('tonalité ambiguë');
    expect(facts).toContain('gardent les dièses du MIDI');
    expect(facts).not.toContain('hors tonalité estimée');
  });

  it('vérifie la tessiture par le programme General MIDI, rien sans source', () => {
    const notes = [{ track: 1, bar: 1, text: '@1:D3/1~70 @2:G3/1~70' }];
    expect(rollFacts(input({ tracks: [{ name: 'Lead', instrument: 'gm-40' }], notes }))).toContain('5 demi-ton(s) sous G3');
    expect(rollFacts(input({ tracks: [{ name: 'Pad', instrument: 'gm-88' }], notes }))).not.toContain('étendue');
  });

  it('parle de notes simultanées, jamais de mains, et compte un accord comme une attaque', () => {
    const facts = rollFacts(input({ notes: F_MAJOR }));
    expect(facts).toContain('Notes simultanées : 4');
    expect(facts).not.toContain('main');
    expect(facts).toContain('maximum 2.0');
  });

  it('relève les crescendos nets des vélocités sur plusieurs mesures', () => {
    const notes = [40, 60, 80, 100].map((velocity, index) => ({ track: 1, bar: index + 1, text: `@1:C4/1~${velocity} @3:E4/1~${velocity}` }));
    const facts = rollFacts(input({ notes }));
    expect(facts).toContain('Dynamique (vélocités MIDI, 1-127) : moyenne 70, de 40 à 100');
    expect(facts).toContain('crescendos nets (≥ 16 de vélocité moyenne sur 3 mesures consécutives ou plus) : m1-4 (40→100) ; decrescendos nets : aucun.');
  });

  it('la batterie : pièces et densité seulement', () => {
    const notes = [{ track: 1, bar: 1, text: '@1:kick/0.25~100 @1:hihat/0.25~80 @2:snare/0.25~100 @3:kick/0.25~100' }];
    const facts = rollFacts(input({ tracks: [{ name: 'Drums', instrument: 'drums' }], notes }));
    expect(facts).toContain('PISTE 1 Drums (batterie) — batterie : 4 coup(s) ; pièces jouées : kick 2, hihat 1, snare 1');
    expect(facts).toContain('densité : médiane 4 coups par mesure jouée, mesures les plus chargées : m1 (4)');
    expect(facts).not.toContain('TONALITÉ');
    expect(facts).not.toContain('ACCORDS');
  });

  it('dit une ligne seule sans accord, et compte les accords à trois classes ou plus', () => {
    const melody = [{ track: 1, bar: 1, text: '@1:C5/1~70 @2:D5/1~70 @3:E5/1~70' }];
    expect(rollFacts(input({ notes: melody }))).toContain('ACCORDS — ligne seule');
    expect(rollFacts(input({ notes: F_MAJOR }))).toMatch(/ACCORDS PAR TEMPS \(noire\)[\s\S]*m1 F/);
  });

  it('relève les artefacts du MIDI : vélocité aberrante, notes empilées', () => {
    const notes = [{ track: 1, bar: 1, text: '@1:C4/1~70 @1:C4/1~70 @2:E4/1~72 @3:G4/1~3 @4:C5/1~71' }];
    const facts = rollFacts(input({ notes }));
    expect(facts).toContain('vélocités aberrantes (≤ 10, ou à 60 ou plus de la médiane de la piste) : m1 t1 3');
    expect(facts).toContain('m1 t1 C4×2');
  });

  it('marque la fenêtre et les mesures coupées', () => {
    const notes = [{ track: 1, bar: 2, text: '@1:C4/1~70 …' }];
    const facts = rollFacts(input({ bars: 300, notesWindow: { fromBar: 1, toBar: 4 }, notes }));
    expect(facts.split('\n')[0]).toBe('FENÊTRE — faits calculés sur les mesures 1 à 4 seulement, sur 300 : le dire si la question porte sur tout le morceau.');
    expect(facts).toContain('Incomplet : mesure(s) coupée(s) au plafond de la notation, notes au-delà non lues : m2.');
  });

  it('une fenêtre vide le dit en premier fait', () => {
    expect(rollFacts(input({ bars: 300, notesWindow: { fromBar: 1, toBar: 0 }, notes: [] })).split('\n')[0]).toBe('FENÊTRE — aucune note envoyée : la mesure 1 dépasse seule le plafond, sur 300 : le dire, ne rien déduire des notes.');
  });

  it('sans voix écrites, aucune conduite des voix', () => {
    expect(rollFacts(input({ notes: F_MAJOR }))).not.toContain('CONDUITE DES VOIX');
  });

  it.each(GOLDEN)('tient sur le golden du front, sans lever ni rendre de NaN : $case', ({ entries }) => {
    const tracks = [...new Set(entries.map((entry) => entry.track))].map((track) => ({ name: `T${track}`, instrument: 'gm-0' }));
    const facts = rollFacts(input({ bars: Math.max(...entries.map((entry) => entry.bar)), tracks, notes: entries }));
    expect(facts).not.toMatch(/NaN|undefined|Infinity/);
    expect(facts).toContain('PISTE 1');
  });
});
