import { describe, expect, it } from 'vitest';
import { formatPrice } from './store-event-format';

describe('formatPrice', () => {
  it('affiche le symbole d’une devise connue, le code sinon', () => {
    expect(formatPrice(9990, 'usd', 'store')).toBe('9,99 $');
    expect(formatPrice(9990, 'chf', 'store')).toBe('9,99 CHF');
  });

  it('préfixe « ~ » un tarif de repli, « — » sans prix', () => {
    expect(formatPrice(9990, undefined, 'list')).toBe('~ 9,99 €');
    expect(formatPrice(undefined, 'usd', 'store')).toBe('—');
  });
});
