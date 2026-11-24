import { describe, expect, it } from 'vitest';
import { formatPrice } from './store-event-format';

describe('formatPrice', () => {
  it('affiche le symbole d’une devise connue', () => {
    expect(formatPrice(9990, 'usd', 'store')).toBe('9,99 $');
  });

  it.each(['constructor', 'toString', '__proto__'])('affiche le code d’une devise %s, homonyme du prototype', (currency) => {
    expect(formatPrice(9990, currency, 'store')).toBe(`9,99 ${currency.toUpperCase()}`);
  });
});
