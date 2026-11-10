import { describe, expect, it } from 'vitest';
import { breathingProgram, rollRange, scoreRange } from './ranges';

describe('scoreRange', () => {
  it('donne la tessiture sourcée par type de partie', () => {
    expect(scoreRange('piano')).toMatchObject({ low: 21, high: 108 });
    expect(scoreRange('violin')).toMatchObject({ low: 55, high: 100 });
    expect(scoreRange('flute')?.note).toBe('B3 exige la patte de si');
  });

  it("le saxophone n'a de tessiture qu'en alto (transposition -9)", () => {
    expect(scoreRange('sax', { chromatic: -9 })).toMatchObject({ name: 'saxophone alto', low: 49, high: 80 });
    expect(scoreRange('sax', { chromatic: -2 })).toBeNull();
    expect(scoreRange('sax')).toBeNull();
  });

  it('aucune tessiture devinée : voix, chœur, orgue, batterie, type inconnu', () => {
    for (const type of ['voice', 'choir', 'organ', 'drums', 'kazoo']) expect(scoreRange(type)).toBeNull();
  });

  it('la guitare acoustique a un plancher seul', () => {
    expect(scoreRange('gtrA')).toMatchObject({ low: 40, high: null });
  });
});

describe('rollRange', () => {
  it('programmes General MIDI en base 0', () => {
    expect(rollRange('gm-0')?.name).toBe('piano');
    expect(rollRange('gm-7')?.name).toBe('piano');
    expect(rollRange('gm-8')).toBeNull();
    expect(rollRange('gm-25')?.name).toBe('guitare acoustique');
    expect(rollRange('gm-26')?.name).toBe('guitare électrique');
    expect(rollRange('gm-33')?.name).toBe('basse');
    expect(rollRange('gm-38')).toBeNull();
    expect(rollRange('gm-40')?.name).toBe('violon');
    expect(rollRange('gm-43')?.name).toBe('contrebasse');
    expect(rollRange('gm-56')?.name).toBe('trompette');
    expect(rollRange('gm-65')?.name).toBe('saxophone alto');
    expect(rollRange('gm-73')?.name).toBe('flûte');
  });

  it('la batterie et les formes inconnues : rien', () => {
    expect(rollRange('drums')).toBeNull();
    expect(rollRange('gm-x')).toBeNull();
  });
});

describe('breathingProgram', () => {
  it('cuivres, anches, flûtes et voix, pas les cordes', () => {
    expect(breathingProgram('gm-56')).toBe(true);
    expect(breathingProgram('gm-73')).toBe(true);
    expect(breathingProgram('gm-53')).toBe(true);
    expect(breathingProgram('gm-40')).toBe(false);
    expect(breathingProgram('drums')).toBe(false);
  });
});
