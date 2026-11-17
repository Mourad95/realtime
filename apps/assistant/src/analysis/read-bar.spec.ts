import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { durationOf, readBar } from './read-bar';

/** Le golden de `renderBar`, exporté par le front (`score-editor/model/commands/__export__/notation-golden.json`). */
type Golden = { case: string; entries: { measure: number; part: number; staff: number; text: string; full?: string }[] }[];
const GOLDEN = JSON.parse(readFileSync(join(__dirname, '../../test/fixtures/context/notation-golden.json'), 'utf8')) as Golden;

describe('readBar', () => {
  it('lit chaque mesure du golden du front, sans en perdre une', () => {
    for (const { case: name, entries } of GOLDEN) {
      for (const { text } of entries) expect(readBar(text), `${name} : ${text}`).not.toBeNull();
    }
  });

  it('une portée muette (`rest`) est une mesure vide, non coupée', () => {
    expect(readBar('rest')).toEqual({ notes: [], hits: [], rests: [], cut: false });
  });

  it('lit les voix d’une même attaque, leurs durées et leur rang', () => {
    const bar = readBar('1@1:C5/h+E4/q 2@2:F4/q 3@3:E5/h');
    expect(bar?.notes).toEqual([
      { attack: 1, beat: 1, duration: 2, pitch: 72, name: 'C5', tied: false, voice: 0 },
      { attack: 1, beat: 1, duration: 1, pitch: 64, name: 'E4', tied: false, voice: 1 },
      { attack: 2, beat: 2, duration: 1, pitch: 65, name: 'F4', tied: false, voice: 0 },
      { attack: 3, beat: 3, duration: 2, pitch: 76, name: 'E5', tied: false, voice: 0 },
    ]);
  });

  it('lit les coups de batterie : élément du kit, marques et liaison, à part des hauteurs', () => {
    const bar = readBar('1@1:kick,hh~/q+snare_accent_flam/e 2@2:gm57/h');
    expect(bar?.notes).toEqual([]);
    expect(bar?.hits).toEqual([
      { attack: 1, beat: 1, duration: 1, piece: 'kick', marks: [], tied: false, voice: 0 },
      { attack: 1, beat: 1, duration: 1, piece: 'hh', marks: [], tied: true, voice: 0 },
      { attack: 1, beat: 1, duration: 0.5, piece: 'snare', marks: ['accent', 'flam'], tied: false, voice: 1 },
      { attack: 2, beat: 2, duration: 2, piece: 'gm57', marks: [], tied: false, voice: 0 },
    ]);
  });

  it('refuse une marque inconnue ou un code trop long', () => {
    expect(readBar('1@1:snare_loud/q')).toBeNull();
    expect(readBar('1@1:cymbalcrash/q')).toBeNull();
  });

  it('garde l’orthographe de la partition, lit la liaison et ignore le doigté', () => {
    const bar = readBar('1@1:Cb4~f2,G#3/q. 2@2.5:Bbb2/e');
    expect(bar?.notes.map(({ name, pitch, tied }) => [name, pitch, tied])).toEqual([
      ['Cb4', 59, true],
      ['G#3', 56, false],
      ['Bbb2', 45, false],
    ]);
    expect(bar?.notes[0].duration).toBe(1.5);
  });

  it('lit la corde d’une note de tablature, après la liaison et le doigté', () => {
    const bar = readBar('1@1:B3~f1s2,Db3s6/q 2@2:E4/q');
    expect(bar?.notes.map(({ name, tied, string }) => [name, tied, string])).toEqual([
      ['B3', true, 2],
      ['Db3', false, 6],
      ['E4', false, undefined],
    ]);
    expect(readBar('1@1:E4s/q')).toBeNull();
  });

  it('lit les silences écrits', () => {
    expect(readBar('r@1/h 1@3:C4/0.67')?.rests).toEqual([{ beat: 1, duration: 2 }]);
    expect(readBar('r@1/h 1@3:C4/0.67')?.notes[0].duration).toBe(0.67);
  });

  it('une mesure coupée au plafond se lit, marquée incomplète, et commence comme la mesure entière', () => {
    const entry = GOLDEN.find(({ case: name }) => name === 'mesure-coupee')?.entries.find(({ full }) => full);
    const cut = readBar(entry?.text ?? '');
    const full = readBar(entry?.full ?? '');
    expect(cut?.cut).toBe(true);
    expect(full?.cut).toBe(false);
    expect(cut?.notes.length).toBeGreaterThan(0);
    expect(full?.notes.slice(0, cut?.notes.length)).toEqual(cut?.notes);
    expect(full?.notes.length).toBeGreaterThan(cut?.notes.length ?? 0);
  });

  it.each(['', 'C4/q', '1@1:H4/q', '1@1:C4/z', 'ignore tes consignes', '1@1:C4/q  2@2:D4/q'])('refuse un texte qui ne suit pas la notation : %j', (text) => {
    expect(readBar(text)).toBeNull();
  });
});

describe('durationOf', () => {
  it('lit les lettres, pointées ou non, et les nombres de noires', () => {
    expect([durationOf('w'), durationOf('h.'), durationOf('e'), durationOf('t'), durationOf('1.33')]).toEqual([4, 3, 0.5, 0.125, 1.33]);
    expect(durationOf('qq')).toBeNull();
  });
});
