import { describe, expect, it } from 'vitest';
import { parisDayOf, parisDayRange, parisTime, shiftDay } from './paris-day';

const range = (day: string) => {
  const { start, end } = parisDayRange(day);
  return [start.toISOString(), end.toISOString()];
};

describe('parisDayRange', () => {
  it("borne un jour d'été (UTC+2) et un jour d'hiver (UTC+1)", () => {
    expect(range('2026-10-19')).toEqual(['2026-10-18T22:00:00.000Z', '2026-10-19T22:00:00.000Z']);
    expect(range('2026-12-01')).toEqual(['2026-11-30T23:00:00.000Z', '2026-12-01T23:00:00.000Z']);
  });

  it("dure 25 h au retour à l'heure d'hiver, 23 h au passage à l'heure d'été", () => {
    expect(range('2026-10-25')).toEqual(['2026-10-24T22:00:00.000Z', '2026-10-25T23:00:00.000Z']);
    expect(range('2026-03-29')).toEqual(['2026-03-28T23:00:00.000Z', '2026-03-29T22:00:00.000Z']);
  });

  it("place 23:30 et 00:30 de Paris dans le bon jour", () => {
    const { start, end } = parisDayRange('2026-10-19');
    const lateEvening = new Date('2026-10-19T21:30:00Z'); // 23:30 Paris le 19
    const afterMidnight = new Date('2026-10-19T22:30:00Z'); // 00:30 Paris le 20
    expect(lateEvening >= start && lateEvening < end).toBe(true);
    expect(afterMidnight < end).toBe(false);
  });

  it.each(['2026-02-30', '19/10/2026', '2026-1-5', ''])('refuse un jour invalide : %s', (day) => {
    expect(() => parisDayRange(day)).toThrow('Jour invalide');
  });
});

describe('jours et heures de Paris', () => {
  it('parisDayOf : le jour de Paris, pas le jour UTC', () => {
    expect(parisDayOf(new Date('2026-10-19T21:59:00Z'))).toBe('2026-10-19');
    expect(parisDayOf(new Date('2026-10-19T22:00:00Z'))).toBe('2026-10-20');
    expect(parisDayOf(new Date('2026-12-31T23:30:00Z'))).toBe('2027-01-01');
  });

  it('shiftDay : traverse les mois et les années', () => {
    expect(shiftDay('2026-11-01', -1)).toBe('2026-10-31');
    expect(shiftDay('2026-12-31', 1)).toBe('2027-01-01');
    expect(() => shiftDay('2026-13-01', 1)).toThrow('Jour invalide');
  });

  it("parisTime : 7 h de Paris en été, en hiver et les jours de changement d'heure", () => {
    expect(parisTime('2026-10-19', 7).toISOString()).toBe('2026-10-19T05:00:00.000Z');
    expect(parisTime('2026-10-25', 7).toISOString()).toBe('2026-10-25T06:00:00.000Z');
    expect(parisTime('2026-03-29', 7).toISOString()).toBe('2026-03-29T05:00:00.000Z');
    expect(parisTime('2026-12-01', 8).toISOString()).toBe('2026-12-01T07:00:00.000Z');
  });

  it.each([2, 24, 7.5])('parisTime refuse l’heure %s', (hour) => {
    expect(() => parisTime('2026-10-19', hour)).toThrow('Heure hors de 3–23');
  });
});
