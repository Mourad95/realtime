import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { readRollBar } from './read-roll-bar';

/** Le golden de `renderRollBar`, exporté par le front (`score/roll-assistant/__export__/roll-notation-golden.json`). */
type Golden = { case: string; entries: { track: number; bar: number; text: string }[] }[];
const GOLDEN = JSON.parse(readFileSync(join(__dirname, '../../test/fixtures/context/roll-notation-golden.json'), 'utf8')) as Golden;

describe('readRollBar', () => {
  it('lit chaque mesure du golden du front', () => {
    for (const { case: name, entries } of GOLDEN) {
      for (const { text } of entries) expect(readRollBar(text), `${name} : ${text}`).not.toBeNull();
    }
  });

  it('lit hauteur, temps, durée en pulsations et vélocité', () => {
    expect(readRollBar('@1.5:E4/2~83 @2:A#2/1.375')?.notes).toEqual([
      { beat: 1.5, duration: 2, pitch: 64, name: 'E4', velocity: 83 },
      { beat: 2, duration: 1.375, pitch: 46, name: 'A#2' },
    ]);
  });

  it('lit une pièce de batterie comme une pièce, sans hauteur', () => {
    expect(readRollBar('@1:kick/0.25~100')?.notes).toEqual([{ beat: 1, duration: 0.25, pitch: null, name: 'kick', piece: 'kick', velocity: 100 }]);
  });

  it('une mesure muette est vide ; une mesure coupée est marquée incomplète', () => {
    expect(readRollBar('rest')).toEqual({ notes: [], cut: false });
    const cut = GOLDEN.find(({ case: name }) => name === 'mesure-coupee')?.entries[0].text ?? '';
    expect(readRollBar(cut)?.cut).toBe(true);
    expect(readRollBar(cut)?.notes.length).toBeGreaterThan(60);
  });

  it.each(['', '@1:E4', '@1:KICK/1', '1@1:C4/q', '@1:E4/2~83  @2:A2/1'])('refuse un texte hors notation : %j', (text) => {
    expect(readRollBar(text)).toBeNull();
  });
});
