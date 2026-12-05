import { type Db, ObjectId } from 'mongodb';
import { describe, expect, it, vi } from 'vitest';
import { eurOnly } from '../stores/store-money';
import { dayReportEvents, readDayFacts } from './day-facts';
import { REPORT_FACT_TYPES } from './report-fact';

/** `facts` rend `rows` ; `users` rend les comptes internes parmi `internal`. */
function fakeFactsDb(rows: unknown[], internal: string[] = []) {
  const toArray = vi.fn<() => Promise<unknown[]>>(async () => rows);
  const find = vi.fn<(filter: unknown, options?: unknown) => { toArray: typeof toArray }>(() => ({ toArray }));
  const users = { find: () => ({ toArray: async () => internal.map((id) => ({ _id: new ObjectId(id) })) }) };
  const collection = vi.fn<(name: string) => unknown>((name) => (name === 'users' ? users : { find }));
  return { db: { collection } as unknown as Db, collection, find };
}

const AT = new Date('2026-10-19T10:00:00Z');

describe('readDayFacts', () => {
  it('lit les faits du rapport dont la source date du jour de Paris', async () => {
    const { db, collection, find } = fakeFactsDb([{ _id: 'f1' }]);
    expect(await readDayFacts(db, '2026-10-19')).toEqual([{ _id: 'f1' }]);
    expect(collection).toHaveBeenCalledWith('facts');
    expect(find).toHaveBeenCalledWith(
      {
        type: { $in: [...REPORT_FACT_TYPES] },
        occurredAt: { $gte: new Date('2026-10-18T22:00:00Z'), $lt: new Date('2026-10-19T22:00:00Z') },
      },
      { projection: { _id: 1, type: 1, occurredAt: 1, recordedAt: 1, payload: 1 } },
    );
  });
});

describe('dayReportEvents', () => {
  it('rend les événements de chaque fait, un fait hors contrat compris', async () => {
    const signup = {
      _id: 'account.signed_up:u',
      type: 'account.signed_up',
      occurredAt: AT,
      recordedAt: AT,
      payload: { userId: '0123456789abcdef01234567', language: 'FR' },
    };
    const { db } = fakeFactsDb([signup, { _id: 'y', type: 'store.event' }]);
    expect(await dayReportEvents(db, '2026-10-19', eurOnly)).toEqual([
      { type: 'signup', family: 'hub', lang: 'FR', userId: '0123456789abcdef01234567' },
      { type: 'unrecognized', family: 'hub', bot: 'facts', excerpt: 'store.event hors contrat' },
    ]);
  });

  it('un fait d’un compte interne ne compte pas', async () => {
    const signup = (userId: string) => ({
      _id: `account.signed_up:${userId}`,
      type: 'account.signed_up',
      occurredAt: AT,
      recordedAt: AT,
      payload: { userId, language: 'FR' },
    });
    const { db } = fakeFactsDb([signup('0123456789abcdef01234567'), signup('aaaaaaaaaaaaaaaaaaaaaaaa')], ['aaaaaaaaaaaaaaaaaaaaaaaa']);
    expect(await dayReportEvents(db, '2026-10-19', eurOnly)).toEqual([
      { type: 'signup', family: 'hub', lang: 'FR', userId: '0123456789abcdef01234567' },
    ]);
  });
});
