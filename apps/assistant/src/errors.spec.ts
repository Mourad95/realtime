import { describe, expect, it } from 'vitest';
import { isDuplicateKey, messageOf } from './errors';

describe('isDuplicateKey', () => {
  it('reconnaît le code 11000 et lui seul, quelle que soit la valeur levée', () => {
    expect(isDuplicateKey(Object.assign(new Error('E11000 duplicate key'), { code: 11000 }))).toBe(true);
    expect(isDuplicateKey({ code: 11000 })).toBe(true);
    for (const other of [{ code: 112 }, { code: '11000' }, new Error('E11000'), {}, null, undefined, 11000, 'E11000']) {
      expect(isDuplicateKey(other)).toBe(false);
    }
  });
});

describe('messageOf', () => {
  it('rend le message d’une Error, sinon la valeur en texte', () => {
    expect(messageOf(new Error('mongo'))).toBe('mongo');
    expect(messageOf('brut')).toBe('brut');
    expect(messageOf(undefined)).toBe('undefined');
  });
});
