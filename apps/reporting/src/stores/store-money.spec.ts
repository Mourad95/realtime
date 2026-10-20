import { describe, expect, it } from 'vitest';
import { ecbToEur, eurOnly, storeMoney } from './store-money';

const AT = new Date('2026-10-18T23:30:00Z');
const toEur = ecbToEur({ '2026-10-16': { USD: 1.165 } });

describe('storeMoney', () => {
  it('rend null sans prix ou sans devise', () => {
    expect(storeMoney({}, AT, eurOnly)).toBeNull();
    expect(storeMoney({ priceMillis: 9990 }, AT, eurOnly)).toBeNull();
  });

  it("convertit au taux du jour UTC du fait, arrondi au centime", () => {
    expect(storeMoney({ priceMillis: 9990, currency: 'usd' }, AT, toEur)).toEqual({ eur: 8.58 });
  });

  it('garde un prix en euros tel quel', () => {
    expect(storeMoney({ priceMillis: 9990, currency: 'eur' }, AT, eurOnly)).toEqual({ eur: 9.99 });
  });

  it('rend le montant dans sa devise sans taux', () => {
    expect(storeMoney({ priceMillis: 9990, currency: 'gbp' }, AT, toEur)).toEqual({ unconverted: { currency: 'GBP', amount: 9.99 } });
    expect(storeMoney({ priceMillis: 9990, currency: 'usd' }, AT, eurOnly)).toEqual({ unconverted: { currency: 'USD', amount: 9.99 } });
  });
});
