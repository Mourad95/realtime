import { describe, expect, it } from 'vitest';
import { diatonic, estimateKey, fifthsOf, keyName, rankKeys, spell } from './key';
import type { NoteEvent } from './timeline';

const event = (pitches: number[], d = 1): NoteEvent => ({ part: 1, line: 'p1s1', bar: 1, t: 0, d, pitches, onsets: pitches, names: [] });

describe('rankKeys', () => {
  it('la gamme de do majeur, tonique et dominante appuyées, donne do majeur en tête', () => {
    const histogram = [4, 0, 2, 0, 2, 2, 0, 3, 0, 2, 0, 1];
    const [best] = rankKeys(histogram);
    expect(best).toMatchObject({ tonic: 0, mode: 'major' });
    expect(best.r).toBeGreaterThan(0.8);
  });

  it('la mineur appuyé sur la et la sensible sol♯ donne la mineur', () => {
    const histogram = [1, 0, 1, 2, 2, 1, 0, 0, 2, 4, 0, 1];
    expect(rankKeys(histogram)[0]).toMatchObject({ tonic: 9, mode: 'minor' });
  });
});

describe('estimateKey', () => {
  it('rien à estimer sans note', () => {
    expect(estimateKey([])).toBeNull();
    expect(estimateKey([event([])])).toBeNull();
  });

  it('les douze classes à poids égal : aucune tonalité ne se détache, la lecture se dit ambiguë', () => {
    const estimate = estimateKey([event(Array.from({ length: 12 }, (_, index) => 60 + index))]);
    expect(estimate?.ambiguous).toBe(true);
  });

  it('une gamme complète de do, tonique longue, se nomme', () => {
    const events = [60, 62, 64, 65, 67, 69, 71].map((pitch) => event([pitch]));
    const estimate = estimateKey([...events, event([60], 4), event([67], 2), event([64], 2)]);
    expect(estimate?.ranked[0]).toMatchObject({ tonic: 0, mode: 'major' });
    expect(estimate?.ambiguous).toBe(false);
  });
});

describe('spell', () => {
  it('suit la tonalité estimée : si♭ en fa majeur, fa♯ en sol majeur', () => {
    expect(spell(58, fifthsOf({ tonic: 5, mode: 'major' }))).toBe('Bb3');
    expect(spell(66, fifthsOf({ tonic: 7, mode: 'major' }))).toBe('F#4');
  });

  it('la sensible du mineur en dièse, la sixte mineure du majeur en bémol', () => {
    expect(spell(68, 0, 'minor')).toBe('G#4');
    expect(spell(68, 0, 'major')).toBe('Ab4');
  });

  it("l'octave suit la lettre : do♭ et si♯ franchissent la barre de l'octave", () => {
    expect(spell(59, -7)).toBe('Cb4');
    expect(spell(60, 7)).toBe('B#3');
  });
});

describe('fifthsOf, diatonic, keyName', () => {
  it('armures des majeurs et des mineurs relatifs', () => {
    expect(fifthsOf({ tonic: 0, mode: 'major' })).toBe(0);
    expect(fifthsOf({ tonic: 9, mode: 'minor' })).toBe(0);
    expect(fifthsOf({ tonic: 2, mode: 'minor' })).toBe(-1);
    expect(fifthsOf({ tonic: 6, mode: 'major' })).toBe(6);
    expect(fifthsOf({ tonic: 1, mode: 'major' })).toBe(-5);
  });

  it('les sept classes de la gamme de fa', () => {
    expect([...diatonic(-1)].sort((a, b) => a - b)).toEqual([0, 2, 4, 5, 7, 9, 10]);
  });

  it('nomme en français, comme les faits du banc', () => {
    expect(keyName({ tonic: 10, mode: 'major' })).toBe('si♭ majeur');
    expect(keyName({ tonic: 1, mode: 'minor' })).toBe('do♯ mineur');
    expect(keyName({ tonic: 1, mode: 'major' })).toBe('ré♭ majeur');
    expect(keyName({ tonic: 8, mode: 'minor' })).toBe('sol♯ mineur');
    expect(keyName({ tonic: 3, mode: 'major' })).toBe('mi♭ majeur');
  });
});
