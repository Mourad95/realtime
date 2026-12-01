import { describe, expect, it } from 'vitest';
import { ecbToEur, eurOnly, storeMoney } from './store-money';

const AT = new Date('2026-10-18T23:30:00Z');
const toEur = ecbToEur({ '2026-10-16': { USD: 1.165 } });

describe('storeMoney', () => {
  it('rend null sans prix ou sans devise', () => {
    expect(storeMoney({}, AT, eurOnly)).toBeNull();
    expect(storeMoney({ priceMillis: 9990 }, AT, eurOnly)).toBeNull();
  });

  it('convertit au taux BCE publié, arrondi au centime', () => {
    expect(storeMoney({ priceMillis: 9990, currency: 'usd' }, AT, toEur)).toEqual({ eur: 8.58 });
  });

  it('prend le taux du jour de Paris, pas du jour UTC, entre minuit et 2 h', () => {
    // 23:30 UTC le 18/10 = 01:30 à Paris le 19/10.
    const rates = ecbToEur({ '2026-10-18': { USD: 1 }, '2026-10-19': { USD: 2 } });
    expect(storeMoney({ priceMillis: 10_000, currency: 'usd' }, AT, rates)).toEqual({ eur: 5 });
  });

  it('garde un prix en euros tel quel', () => {
    expect(storeMoney({ priceMillis: 9990, currency: 'eur' }, AT, eurOnly)).toEqual({ eur: 9.99 });
  });

  it('rend le montant dans sa devise sans taux', () => {
    expect(storeMoney({ priceMillis: 9990, currency: 'gbp' }, AT, toEur)).toEqual({ unconverted: { currency: 'GBP', amount: 9.99 } });
    expect(storeMoney({ priceMillis: 9990, currency: 'usd' }, AT, eurOnly)).toEqual({ unconverted: { currency: 'USD', amount: 9.99 } });
  });
});
