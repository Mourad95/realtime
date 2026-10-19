import { describe, expect, it } from 'vitest';
import { parisDayRange } from './paris-day';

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
