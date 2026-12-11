import { describe, expect, it } from 'vitest';
import { UNRECOGNIZED_EXCERPT_MAX, unrecognized } from './report-event';

describe('unrecognized', () => {
  it('garde un extrait court tel quel', () => {
    expect(unrecognized('facts', 'type hors contrat')).toMatchObject({ excerpt: 'type hors contrat' });
  });

  it('garde un extrait de la longueur maximale tel quel', () => {
    const excerpt = 'a'.repeat(UNRECOGNIZED_EXCERPT_MAX);
    expect(unrecognized('facts', excerpt)).toMatchObject({ excerpt });
  });

  it('coupe un type de 3 000 caractères et le dit par une ellipse', () => {
    const event = unrecognized('facts', 'x'.repeat(3000));
    if (event.type !== 'unrecognized') throw new Error('type inattendu');
    expect(event.excerpt).toHaveLength(UNRECOGNIZED_EXCERPT_MAX);
    expect(event.excerpt.endsWith('…')).toBe(true);
  });

  it('ne scinde pas un caractère hors plan de base à la coupure', () => {
    const event = unrecognized('facts', `${'a'.repeat(UNRECOGNIZED_EXCERPT_MAX - 2)}😀😀😀`);
    if (event.type !== 'unrecognized') throw new Error('type inattendu');
    expect(event.excerpt).toBe(`${'a'.repeat(UNRECOGNIZED_EXCERPT_MAX - 2)}😀…`);
    expect(Array.from(event.excerpt)).toHaveLength(UNRECOGNIZED_EXCERPT_MAX);
  });
});
