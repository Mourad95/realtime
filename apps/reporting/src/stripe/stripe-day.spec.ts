import type { Db } from 'mongodb';
import type Stripe from 'stripe';
import { describe, expect, it, vi } from 'vitest';
import { hubSaleFacts, saleFactsByReference, STRIPE_CONCURRENCY, stripeDay } from './stripe-day';

const charge = (amount: number, reference?: string, paymentIntent?: string) => ({
  id: `txn_${amount}`,
  type: 'charge',
  amount,
  currency: 'eur',
  source: {
    object: 'charge',
    payment_intent: { id: paymentIntent, metadata: {}, payment_details: { order_reference: reference ?? null } },
  },
});

async function* iterate<T>(items: readonly T[]) {
  yield* items;
}

type Session = { id: string; invoice: unknown };

function fakeStripe(transactions: unknown[], sessions: Record<string, unknown> = {}, sessionsOfIntent: Record<string, Session> = {}) {
  const list = vi.fn<() => AsyncGenerator<unknown>>(() => iterate(transactions));
  const retrieve = vi.fn<(id: string) => Promise<Session>>(async (id) => ({ id, invoice: sessions[id] ?? null }));
  const listSessions = vi.fn<(params: { payment_intent: string; limit: number }) => Promise<{ data: Session[] }>>(async ({ payment_intent }) => ({
    data: sessionsOfIntent[payment_intent] ? [sessionsOfIntent[payment_intent]] : [],
  }));
  const client = { balanceTransactions: { list }, checkout: { sessions: { retrieve, list: listSessions } } } as unknown as Stripe;
  return { client, list, retrieve, listSessions };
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

  it('nomme la session dont la lecture échoue, et laisse remonter l’erreur', async () => {
    const { client, retrieve } = fakeStripe([]);
    const panne = Object.assign(new Error('Stripe 429'), { type: 'StripeRateLimitError', statusCode: 429, requestId: 'req_1' });
    retrieve.mockRejectedValue(panne);

    await expect(hubSaleFacts(client, fakeFactsDb([]).db, ['cs_abo'])).rejects.toMatchObject({
      message: 'session Checkout cs_abo illisible (StripeRateLimitError 429 req_1) : Stripe 429',
      cause: panne,
    });
  });

  it.each([
    ['un 403', Object.assign(new Error('permission'), { type: 'StripePermissionError', statusCode: 403 }), 'session Checkout cs_abo illisible (StripePermissionError 403) : permission'],
    ['un 400', Object.assign(new Error('requête'), { type: 'StripeInvalidRequestError', statusCode: 400 }), 'session Checkout cs_abo illisible (StripeInvalidRequestError 400) : requête'],
    ['un objet', { code: 'ETIMEDOUT', detail: { long: true } }, "session Checkout cs_abo illisible : { code: 'ETIMEDOUT', detail: [Object] }"],
  ])('fait échouer la lecture de la session sur %s', async (_, rejection, message) => {
    const { client, retrieve } = fakeStripe([]);
    retrieve.mockRejectedValue(rejection);

    const error = await hubSaleFacts(client, fakeFactsDb([]).db, ['cs_abo']).catch((thrown: unknown) => thrown);

    expect((error as Error).message).toBe(message);
  });

  it('ne copie sur l’erreur que les champs Stripe définis', async () => {
    const { client, retrieve } = fakeStripe([]);
    retrieve.mockRejectedValue(Object.assign(new Error('réseau'), { name: 'StripeConnectionError', type: 'StripeConnectionError' }));

    const error = (await hubSaleFacts(client, fakeFactsDb([]).db, ['cs_abo']).catch((thrown: unknown) => thrown)) as Error;

    expect(Object.keys(error).sort()).toEqual(['name', 'type']);
    expect(error.stack?.split('\n')[0]).toBe('StripeConnectionError: session Checkout cs_abo illisible (StripeConnectionError) : réseau');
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

  it('nomme le compte et le jour quand la lecture du solde échoue', async () => {
    const legacy = fakeStripe([]);
    legacy.list.mockImplementation(async function* () {
      yield* [];
      throw Object.assign(new Error('clé révoquée'), { type: 'StripeAuthenticationError', statusCode: 401 });
    });

    await expect(stripeDay({ hub: fakeStripe([]).client, legacy: legacy.client }, fakeFactsDb([]).db, '2026-11-18')).rejects.toThrow(
      'transactions du solde legacy du 2026-11-18 illisible (StripeAuthenticationError 401) : clé révoquée',
    );
  });

  // Relevé du 19/11 sur 31 jours : 6 ventes HUB sans fait pour leur référence, dont la
  // PaymentIntent mène à une session Checkout puis à la facture qui porte le fait.
  describe('repli par la session Checkout de la PaymentIntent', () => {
    const noLegacy = () => fakeStripe([]).client;

    it('rattache une ligne sans fait par la facture de la session de sa PaymentIntent', async () => {
      const hub = fakeStripe([charge(454, undefined, 'pi_clp'), charge(1225, 'cs_inconnue', 'pi_aud')], {}, {
        pi_clp: { id: 'cs_clp', invoice: 'in_clp' },
        pi_aud: { id: 'cs_aud', invoice: { id: 'in_aud' } },
      });
      const { db } = fakeFactsDb([fact('in_clp', 'transcription', 'new'), fact('in_aud', 'transcription', 'new')]);

      const day = await stripeDay({ hub: hub.client, legacy: noLegacy() }, db, '2026-11-18');

      expect(hub.listSessions.mock.calls.map(([params]) => params)).toEqual([
        { payment_intent: 'pi_clp', limit: 1 },
        { payment_intent: 'pi_aud', limit: 1 },
      ]);
      expect(day).toEqual({
        events: [
          { type: 'revenue', family: 'transcription', amount: 4.54, kind: 'new' },
          { type: 'revenue', family: 'transcription', amount: 12.25, kind: 'new' },
        ],
        unattributed: [],
      });
    });

    it("rattache un achat ponctuel par l'identifiant de la session, sans facture", async () => {
      const hub = fakeStripe([charge(900, undefined, 'pi_achat')], {}, { pi_achat: { id: 'cs_achat', invoice: null } });
      const { db } = fakeFactsDb([fact('cs_achat', 'learning', 'one_shot')]);

      const day = await stripeDay({ hub: hub.client, legacy: noLegacy() }, db, '2026-11-18');

      expect(day.events).toEqual([{ type: 'revenue', family: 'learning', amount: 9, kind: 'one_shot' }]);
    });

    it('laisse non rattachée une ligne dont la session ne mène à aucun fait', async () => {
      const hub = fakeStripe([charge(1900, undefined, 'pi_sans_fait'), charge(500, undefined, 'pi_sans_session')], {}, {
        pi_sans_fait: { id: 'cs_x', invoice: 'in_x' },
      });
      const { db } = fakeFactsDb([]);

      const day = await stripeDay({ hub: hub.client, legacy: noLegacy() }, db, '2026-11-13');

      expect(day.unattributed.map((line) => line.id)).toEqual(['txn_1900', 'txn_500']);
    });

    it('rattache une reprise payment_reversal par la session de sa PaymentIntent, en CA négatif', async () => {
      const reversal = { ...charge(-900, undefined, 'pi_repris'), id: 'txn_repris', type: 'payment_reversal' };
      const hub = fakeStripe([reversal], {}, { pi_repris: { id: 'cs_repris', invoice: null } });
      const { db } = fakeFactsDb([fact('cs_repris', 'learning', 'one_shot')]);

      const day = await stripeDay({ hub: hub.client, legacy: noLegacy() }, db, '2026-11-18');

      expect(day).toEqual({ events: [{ type: 'revenue', family: 'learning', amount: -9, kind: 'one_shot' }], unattributed: [] });
    });

    it('laisse non rattachée une reprise payment_reversal sans PaymentIntent dépliée, sans chercher de session', async () => {
      const reversal = { ...charge(-900), id: 'txn_repris', type: 'payment_reversal', source: { object: 'charge', payment_intent: 'pi_brut' } };
      const hub = fakeStripe([reversal]);
      const { db } = fakeFactsDb([]);

      const day = await stripeDay({ hub: hub.client, legacy: noLegacy() }, db, '2026-11-18');

      expect(hub.listSessions).not.toHaveBeenCalled();
      expect(day.unattributed.map((line) => line.id)).toEqual(['txn_repris']);
      expect(day.events.filter((event) => event.type === 'revenue')).toEqual([]);
    });

    // Un rapport parti n'est plus renvoyé (`claimSend`) : une panne doit faire échouer le calcul,
    // que `ReportService` retente toutes les 10 min, plutôt que poster un CA sous-évalué.
    it('fait échouer le jour quand la recherche de session échoue, au lieu de poster un CA incomplet', async () => {
      const hub = fakeStripe([charge(1900, undefined, 'pi_panne'), charge(454, undefined, 'pi_clp')], {}, {
        pi_clp: { id: 'cs_clp', invoice: 'in_clp' },
      });
      const panne = Object.assign(new Error('Stripe 500'), { type: 'StripeAPIError', statusCode: 500 });
      hub.listSessions.mockImplementation(async ({ payment_intent }) => {
        if (payment_intent === 'pi_panne') throw panne;
        return { data: [{ id: 'cs_clp', invoice: 'in_clp' }] };
      });
      const { db } = fakeFactsDb([fact('in_clp', 'transcription', 'new')]);

      // Le journal de `ReportService` ne porte que `message`, Slack que `name`.
      const error = await stripeDay({ hub: hub.client, legacy: noLegacy() }, db, '2026-11-18').catch((thrown: unknown) => thrown);
      expect(error).toMatchObject({ name: 'Error', cause: panne, type: 'StripeAPIError', statusCode: 500 });
      expect((error as Error).message).toBe('session Checkout de pi_panne illisible (StripeAPIError 500) : Stripe 500');
    });

    it('nomme la PaymentIntent même pour un rejet qui n’est pas une Error', async () => {
      const hub = fakeStripe([charge(1900, undefined, 'pi_panne')]);
      hub.listSessions.mockRejectedValue('timeout');

      await expect(stripeDay({ hub: hub.client, legacy: noLegacy() }, fakeFactsDb([]).db, '2026-11-18')).rejects.toThrow(
        "session Checkout de pi_panne illisible : 'timeout'",
      );
    });

    it(`n'interroge Stripe que par lots de ${STRIPE_CONCURRENCY}`, async () => {
      const intents = Array.from({ length: 12 }, (_, index) => `pi_${index}`);
      const hub = fakeStripe(intents.map((id, index) => charge(100 + index, undefined, id)));
      let inFlight = 0;
      let peak = 0;
      hub.listSessions.mockImplementation(async () => {
        peak = Math.max(peak, ++inFlight);
        await new Promise((resolve) => setTimeout(resolve, 1));
        inFlight -= 1;
        return { data: [] };
      });

      const day = await stripeDay({ hub: hub.client, legacy: noLegacy() }, fakeFactsDb([]).db, '2026-11-18');

      expect(hub.listSessions).toHaveBeenCalledTimes(12);
      expect(peak).toBe(STRIPE_CONCURRENCY);
      expect(day.unattributed).toHaveLength(12);
    });

    it("n'interroge Stripe ni pour une ligne déjà rattachée, ni pour une ligne legacy", async () => {
      const hub = fakeStripe([charge(999, 'in_1', 'pi_1')]);
      const legacy = fakeStripe([charge(1200, undefined, 'pi_legacy')]);
      const { db } = fakeFactsDb([fact('in_1')]);

      await stripeDay({ hub: hub.client, legacy: legacy.client }, db, '2026-11-18');

      expect(hub.listSessions).not.toHaveBeenCalled();
      expect(legacy.listSessions).not.toHaveBeenCalled();
    });
  });
});
