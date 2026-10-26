import type { Db } from 'mongodb';
import type Stripe from 'stripe';
import { describe, expect, it, vi } from 'vitest';
import type { ToEur } from '../stores/store-money';
import { hubSaleFacts, saleFactsByReference, stripeDay } from './stripe-day';

const charge = (amount: number, reference?: string) => ({
  id: `txn_${amount}`,
  type: 'charge',
  amount,
  currency: 'eur',
  source: { object: 'charge', payment_intent: { metadata: {}, payment_details: { order_reference: reference ?? null } } },
});

async function* iterate<T>(items: readonly T[]) {
  yield* items;
}

function fakeStripe(transactions: unknown[], sessions: Record<string, unknown> = {}) {
  const list = vi.fn<() => AsyncGenerator<unknown>>(() => iterate(transactions));
  const retrieve = vi.fn<(id: string) => Promise<{ id: string; invoice: unknown }>>(async (id) => ({ id, invoice: sessions[id] ?? null }));
  return { client: { balanceTransactions: { list }, checkout: { sessions: { retrieve } } } as unknown as Stripe, list, retrieve };
}

const fact = (orderReference: string, family = 'transcription', kind = 'renewal') => ({
  _id: `payment.succeeded:${orderReference}`,
  payload: { orderReference, family, kind },
});

/** Une collection `facts` qui filtre par `payload.orderReference.$in`, comme Mongo. */
function fakeFactsDb(rows: ReturnType<typeof fact>[]) {
  type Filter = { 'payload.orderReference': { $in: string[] } };
  const find = vi.fn<(filter: Filter, options?: unknown) => { toArray: () => Promise<ReturnType<typeof fact>[]> }>((filter) => ({
    toArray: async () => rows.filter((row) => filter['payload.orderReference'].$in.includes(row.payload.orderReference)),
  }));
  return { db: { collection: () => ({ find }) } as unknown as Db, find };
}

describe('saleFactsByReference', () => {
  it('ne lit rien sans référence', async () => {
    const { db, find } = fakeFactsDb([]);
    expect(await saleFactsByReference(db, [])).toEqual(new Map());
    expect(find).not.toHaveBeenCalled();
  });

  it('lit les faits HUB des références et écarte un fait hors contrat', async () => {
    const { db, find } = fakeFactsDb([fact('in_1'), { ...fact('in_2'), payload: { orderReference: 'in_2', family: 'hub', kind: 'new' } }]);
    expect(await saleFactsByReference(db, ['in_1', 'in_2'])).toEqual(new Map([['in_1', { family: 'transcription', kind: 'renewal' }]]));
    expect(find).toHaveBeenCalledWith(
      { type: 'payment.succeeded', 'payload.account': 'hub', 'payload.orderReference': { $in: ['in_1', 'in_2'] } },
      { projection: { 'payload.orderReference': 1, 'payload.family': 1, 'payload.kind': 1 } },
    );
  });
});

describe('hubSaleFacts', () => {
  it('résout une session sans fait par sa facture, et seulement elle', async () => {
    const { client, retrieve } = fakeStripe([], { cs_abo: 'in_abo', cs_vide: null, cs_objet: { id: 'in_objet' } });
    const { db } = fakeFactsDb([fact('cs_achat', 'learning', 'one_shot'), fact('in_abo', 'learning', 'new'), fact('in_objet')]);
    const facts = await hubSaleFacts(client, db, ['cs_achat', 'cs_abo', 'cs_vide', 'cs_objet', 'in_absente']);
    expect(facts).toEqual(
      new Map([
        ['cs_achat', { family: 'learning', kind: 'one_shot' }],
        ['cs_abo', { family: 'learning', kind: 'new' }],
        ['cs_objet', { family: 'transcription', kind: 'renewal' }],
      ]),
    );
    expect(retrieve.mock.calls.map(([id]) => id)).toEqual(['cs_abo', 'cs_vide', 'cs_objet']);
  });
});

describe('stripeDay', () => {
  it('lit le jour de Paris sur les deux comptes et rattache les ventes HUB', async () => {
    const hub = fakeStripe([charge(999, 'in_1'), charge(500, 'in_1'), { id: 'fee', type: 'stripe_fee', amount: -30, currency: 'eur', source: null }]);
    const legacy = fakeStripe([charge(1200, 'in_legacy')]);
    const { db, find } = fakeFactsDb([fact('in_1')]);

    const day = await stripeDay({ hub: hub.client, legacy: legacy.client }, db, '2026-10-18');

    expect(hub.list).toHaveBeenCalledWith({
      created: { gte: Date.parse('2026-10-17T22:00:00Z') / 1000, lt: Date.parse('2026-10-18T22:00:00Z') / 1000 },
      limit: 100,
      expand: ['data.source.payment_intent'],
    });
    expect(find.mock.calls[0][0]['payload.orderReference'].$in).toEqual(['in_1']);
    expect(day).toEqual({
      events: [
        { type: 'revenue', family: 'transcription', amount: 9.99, kind: 'renewal' },
        { type: 'revenue', family: 'transcription', amount: 5, kind: 'renewal' },
        { type: 'revenue', family: 'learning', amount: 12 },
      ],
      unattributed: [],
    });
  });

  it('convertit une vente PayPal hors euro au taux BCE du jour du rapport', async () => {
    const payPal = {
      id: 'txn_pp',
      type: 'payment',
      amount: 0,
      currency: 'eur',
      source: { object: 'charge', amount: 1399, currency: 'usd', payment_method_details: { type: 'paypal' }, payment_intent: null },
    };
    const toEur = vi.fn<ToEur>(() => 12.4989);
    const day = await stripeDay({ hub: fakeStripe([]).client, legacy: fakeStripe([payPal]).client }, fakeFactsDb([]).db, '2026-10-24', toEur);

    expect(toEur).toHaveBeenCalledWith(13.99, 'USD', '2026-10-24');
    expect(day.events).toEqual([{ type: 'revenue', family: 'learning', amount: 12.5 }]);
  });
});
