import { describe, expect, it } from 'vitest';
import { chordOf, chordsBlock, SINGLE_LINE } from './chords';
import { scoreTimeline, type ScoreEntry } from './timeline';

const weights = (pcs: Record<number, number>) => Array.from({ length: 12 }, (_, pc) => pcs[pc] ?? 0);
const header = (beats: number, beatType: number) => ({ time: { beats, beatType }, tempo: { bpm: 100, beatUnit: 'quarter', dotted: false } });
const bar = (measure: number, text: string, part = 1, staff = 1): ScoreEntry => ({ measure, part, staff, text });

describe('chordOf', () => {
  it('nomme triades et septièmes, la basse renversée après une barre', () => {
    expect(chordOf(weights({ 0: 1, 4: 1, 7: 1 }), 0)).toBe('C');
    expect(chordOf(weights({ 0: 1, 4: 1, 7: 1 }), 4)).toBe('C/E');
    expect(chordOf(weights({ 9: 1, 0: 1, 4: 1 }), 9)).toBe('Am');
    expect(chordOf(weights({ 7: 1, 11: 1, 2: 1, 5: 1 }), 7)).toBe('G7');
  });

  it('« ? » quand les notes étrangères pèsent trop', () => {
    expect(chordOf(weights({ 0: 1, 1: 1, 2: 1, 3: 1, 6: 1, 8: 1, 10: 1 }), 0)).toBe('?');
  });

  it('rien sans note', () => {
    expect(chordOf(weights({}), null)).toBeNull();
  });
});

describe('chordsBlock', () => {
  it('une ligne seule : aucun accord écrit', () => {
    const timeline = scoreTimeline(header(4, 4), [bar(1, '1@1:C4/q 2@2:E4/q 3@3:G4/h')]);
    expect(chordsBlock(timeline, timeline.events, true)).toBe(SINGLE_LINE);
  });

  it('par temps en 4/4, répétitions comprimées, deux notes entre parenthèses, silence en tiret', () => {
    const timeline = scoreTimeline(header(4, 4), [bar(1, '1@1:C4,E4,G4/h 2@3:G3,B3,D4/h'), bar(2, '1@1:C4,G4/q r@2/q r@3/h')]);
    const block = chordsBlock(timeline, timeline.events, false) ?? '';
    expect(block.startsWith('ACCORDS PAR TEMPS (noire) — ')).toBe(true);
    expect(block.split('\n')[1]).toBe('m1 C×2 G×2 | m2 (C+G) —×3');
  });

  it('à la noire pointée en 6/8', () => {
    const timeline = scoreTimeline(header(6, 8), [bar(1, '1@1:F3,A3,C4/q. 2@4:C3,E3,G3/q.')]);
    const block = chordsBlock(timeline, timeline.events, false) ?? '';
    expect(block).toContain('ACCORDS PAR NOIRE POINTÉE');
    expect(block.split('\n')[1]).toBe('m1 F C');
  });
});
