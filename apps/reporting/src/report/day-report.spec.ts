import type { Db } from 'mongodb';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { stripeDay, type StripeClients } from '../stripe/stripe-day';
import type { BalanceLine } from '../stripe/balance-line';
import { aggregate } from './aggregate';
import { dayReportEvents } from './day-facts';
import { computeDayReport } from './day-report';

vi.mock('./day-facts', () => ({ dayReportEvents: vi.fn<typeof dayReportEvents>() }));
vi.mock('../stripe/stripe-day', () => ({ stripeDay: vi.fn<typeof stripeDay>() }));

const factsDb = {} as Db;
const stripe = {} as StripeClients;
const line: BalanceLine = { id: 'txn_orphelin', account: 'hub', side: 'refund', amount: -5, currency: 'eur' };

describe('computeDayReport', () => {
  beforeEach(() => {
    vi.mocked(dayReportEvents).mockResolvedValue([{ type: 'signup', family: 'hub', lang: 'fr' }]);
    vi.mocked(stripeDay).mockResolvedValue({ events: [{ type: 'revenue', family: 'learning', amount: 12 }], unattributed: [line] });
  });

  it('agrège les faits et les ventes Stripe du jour, aux taux BCE', async () => {
    const report = await computeDayReport({ factsDb, stripe, fetchRates: async () => ({ '2026-10-16': { USD: 2 } }) }, '2026-10-18');

    expect(report).toEqual({
      day: '2026-10-18',
      aggregate: aggregate([
        { type: 'signup', family: 'hub', lang: 'fr' },
        { type: 'revenue', family: 'learning', amount: 12 },
      ]),
      unattributed: ['txn_orphelin'],
      ecbRates: true,
    });
    const toEur = vi.mocked(dayReportEvents).mock.calls[0][2];
    expect(stripeDay).toHaveBeenCalledWith(stripe, factsDb, '2026-10-18', toEur);
    expect(toEur(10, 'USD', '2026-10-18')).toBe(5);
  });

  it('sans taux BCE, seul l’euro se convertit et le rapport le signale', async () => {
    const report = await computeDayReport({ factsDb, stripe, fetchRates: async () => Promise.reject(new Error('HTTP 503')) }, '2026-10-18');

    expect(report.ecbRates).toBe(false);
    const toEur = vi.mocked(dayReportEvents).mock.calls.at(-1)![2];
    expect(toEur(10, 'USD', '2026-10-18')).toBeNull();
    expect(toEur(10, 'EUR', '2026-10-18')).toBe(10);
  });

  it('une source Stripe en échec fait échouer le rapport', async () => {
    vi.mocked(stripeDay).mockRejectedValue(new Error('StripeConnectionError'));
    await expect(computeDayReport({ factsDb, stripe, fetchRates: async () => ({}) }, '2026-10-18')).rejects.toThrow('StripeConnectionError');
  });
});
