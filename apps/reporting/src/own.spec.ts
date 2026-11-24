import { describe, expect, it } from 'vitest';
import { own, setOwn } from './own';

const INHERITED = ['constructor', 'toString', '__proto__', 'hasOwnProperty'];

describe('own', () => {
  it('rend la valeur propre', () => {
    expect(own({ a: 1 }, 'a')).toBe(1);
  });

  it.each(INHERITED)('rend undefined pour %s, hérité du prototype', (key) => {
    expect(own<number>({ a: 1 }, key)).toBeUndefined();
  });
});

describe('setOwn', () => {
  it.each(INHERITED)('pose %s comme clé propre, prototype intact', (key) => {
    const table: Record<string, number> = {};
    expect(setOwn(table, key, 3)).toBe(3);
    expect(Object.keys(table)).toEqual([key]);
    expect(own(table, key)).toBe(3);
    expect(Object.getPrototypeOf(table)).toBe(Object.prototype);
  });
});
