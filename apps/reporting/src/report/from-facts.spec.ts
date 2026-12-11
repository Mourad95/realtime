import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { GOLDEN, fact, reportEvents } from '../../test/v57-rules';
import { feedText } from '../feed/feed-text';
import { aggregate } from './aggregate';
import { reportEventsOf } from './from-facts';
import type { ReportEvent } from './report-event';

/** Les kinds que hub/api peut écrire (`STORE_EVENT_KINDS`), relevés par `generate.cjs`. */
const storeGolden = JSON.parse(readFileSync(join(__dirname, '../../test/fixtures/store-event/golden.json'), 'utf8')) as {
  storeEventMeta: Record<string, unknown>;
};
const AT = new Date('2026-10-19T10:00:00Z');
const doc = (type: string, payload: Record<string, unknown>) => ({ _id: `${type}:x`, type, occurredAt: AT, recordedAt: AT, payload });

describe('faits de compte : mêmes compteurs que slack-report sur le message du fil', () => {
  it.each(GOLDEN)('$name', ({ fact: f, events }) => {
    expect(aggregate(reportEventsOf(f))).toStrictEqual(aggregate(events as ReportEvent[]));
  });

  it("retire les espaces d'un libellé d'offre, comme la relecture du message", () => {
    const started = fact('subscription.started', { language: 'FR', offerType: 'solo', service: 'BassConvert', offerLabel: 'Solo ' });
    const fromMessage = reportEvents(feedText(started, 'a@b.fr')) as ReportEvent[];
    expect(aggregate(reportEventsOf(started))).toStrictEqual(aggregate(fromMessage));
  });

  it("ne compte pas le départ d'un plan remplacé, que le fil ne poste pas", () => {
    const superseded = fact('subscription.ended', { language: 'FR', offerType: 'solo', reason: 'superseded' });
    expect(reportEventsOf(superseded)).toEqual([]);
  });

  it("compte en apprentissage un abonnement PianoGo web, quelle que soit l'offre", () => {
    const started = fact('subscription.started', { language: 'FR', offerType: 'universe', service: 'pianogo', offerLabel: 'PREMIUM MENSUEL' });
    expect(reportEventsOf(started)).toEqual([
      { type: 'subscription', family: 'learning', store: 'web', offer: 'PREMIUM MENSUEL', app: 'PianoGo' },
    ]);
    const ended = fact('subscription.ended', { language: 'FR', offerType: 'galaxy', service: 'PianoGo', reason: 'canceled' });
    expect(reportEventsOf(ended)).toEqual([{ type: 'unsubscribe', family: 'learning' }]);
  });

  it("compte une première utilisation PianoGo sans plateforme en surface inconnue", () => {
    const firstUse = fact('app.first_used', { language: 'FR', app: 'pianogo' });
    expect(reportEventsOf(firstUse)).toEqual([
      { type: 'first_use', family: 'learning', app: 'PianoGo', surface: 'unknown', userId: firstUse.payload.userId },
    ]);
  });

  it("garde le compte de l'inscription et de la première utilisation, pour les actifs du jour", () => {
    const events = [
      fact('account.signed_up', { language: 'FR' }),
      fact('app.first_used', { language: 'FR', app: 'pianogo', platform: 'mobile' }),
      fact('app.first_used', { language: 'FR', app: 'GuitarConvert' }),
    ].flatMap((f) => reportEventsOf(f));
    expect(aggregate(events).sameDayActive).toEqual({ transcription: 1, learning: 1, hub: 1 });
  });
});

const hub = { account: 'hub', family: 'transcription' };
const legacy = { account: 'legacy', family: 'learning' };

describe('faits de facturation Stripe', () => {
  it.each<[string, string, Record<string, unknown>, ReportEvent[]]>([
    ['HUB, conversion d’essai', 'payment.succeeded', { ...hub, kind: 'trial_conversion' }, [
      { type: 'trial_conversion', family: 'transcription' },
    ]],
    ['HUB, nouveau client : compté par subscription.started', 'payment.succeeded', { ...hub, kind: 'new' }, []],
    ['HUB, renouvellement : montant seul (R6)', 'payment.succeeded', { ...hub, kind: 'renewal' }, []],
    ['legacy, nouveau client', 'payment.succeeded', { ...legacy, kind: 'new' }, [
      { type: 'subscription', family: 'learning', store: 'web' },
    ]],
    ['legacy, conversion d’essai : abonné et essai converti', 'payment.succeeded', { ...legacy, kind: 'trial_conversion' }, [
      { type: 'subscription', family: 'learning', store: 'web' },
      { type: 'trial_conversion', family: 'learning' },
    ]],
    ['legacy, renouvellement : montant seul (R6)', 'payment.succeeded', { ...legacy, kind: 'renewal' }, []],
    ['essai HUB', 'subscription.trial_started', hub, [{ type: 'trial_start', family: 'transcription' }]],
    ['essai legacy', 'subscription.trial_started', legacy, [{ type: 'trial_start', family: 'learning' }]],
    ['signal HUB', 'billing.signal', { ...hub, signal: 'dunning' }, [
      { type: 'signal', family: 'transcription', signal: 'dunning' },
    ]],
    ['annulation programmée legacy', 'billing.signal', { ...legacy, signal: 'cancel_scheduled' }, [
      { type: 'signal', family: 'learning', signal: 'cancel_scheduled' },
    ]],
    ['départ legacy', 'billing.signal', { ...legacy, signal: 'ended' }, [{ type: 'unsubscribe', family: 'learning' }]],
    ['ended HUB : départ compté par subscription.ended', 'billing.signal', { ...hub, signal: 'ended' }, []],
    ['litige, compté au Hub', 'billing.signal', { ...hub, signal: 'dispute_opened' }, [
      { type: 'signal', family: 'hub', signal: 'dispute' },
    ]],
  ])('%s', (_name, type, payload, expected) => {
    expect(reportEventsOf(doc(type, payload))).toEqual(expected);
  });

  it('un signal HUB tombe dans le bon compteur de famille', () => {
    const agg = aggregate(reportEventsOf(doc('billing.signal', { ...hub, signal: 'cancel_scheduled' })));
    expect(agg.transcription.intentions).toBe(1);
  });
});

const store = (kind: string, extra: Record<string, unknown> = {}) =>
  doc('store.event', { store: 'apple', kind, sandbox: false, b2b: false, externalEventId: 'n1', ...extra });

describe('faits store', () => {
  it.each<[string, ReportEvent[]]>([
    ['TRIAL_START', [{ type: 'trial_start', family: 'learning' }]],
    ['SUBSCRIBED', [{ type: 'subscription', family: 'learning', store: 'apple' }]],
    ['RESUBSCRIBE', [{ type: 'resubscribe', family: 'learning' }]],
    ['RECOVERED', [{ type: 'recovered', family: 'learning' }]],
    ['REFUND_REVERSED', [{ type: 'refund_reversed', family: 'learning' }]],
    ['REFUND_REQUESTED', []],
    ['REFUND_DECLINED', []],
    ['DID_FAIL_TO_RENEW', [{ type: 'risk', family: 'learning', risk: 'failed_rebill' }]],
    ['ON_HOLD', [{ type: 'risk', family: 'learning', risk: 'on_hold' }]],
    ['GRACE_PERIOD_EXPIRED', [{ type: 'risk', family: 'learning', risk: 'grace_expired' }]],
    ['AUTO_RENEW_DISABLED', [{ type: 'risk', family: 'learning', risk: 'intention' }]],
    ['EXPIRED', [{ type: 'unsubscribe', family: 'learning' }]],
    ['DID_RENEW', [{ type: 'unrecognized', family: 'hub', bot: 'facts', excerpt: 'store.event DID_RENEW sans prix' }]],
    ['REFUND', [{ type: 'unrecognized', family: 'hub', bot: 'facts', excerpt: 'store.event REFUND sans prix' }]],
    ['REVOKE', []],
    ['PRICE_INCREASE_CONFIRMED', []],
    ['OFFER_REDEEMED', []],
    ['RENEWAL_EXTENDED', []],
    ['DID_CHANGE_RENEWAL_PREF', []],
  ])('%s', (kind, expected) => {
    expect(reportEventsOf(store(kind))).toEqual(expected);
  });

  it('isole les essais et abonnements B2B en cohortes', () => {
    expect(reportEventsOf(store('TRIAL_START', { b2b: true }))).toEqual([
      { type: 'cohort', family: 'learning', cohort: 'b2b_trial' },
    ]);
    expect(reportEventsOf(store('SUBSCRIBED', { store: 'google', b2b: true }))).toEqual([
      { type: 'cohort', family: 'learning', cohort: 'b2b_subscription' },
    ]);
  });

  const priced = { priceMillis: 9990, currency: 'eur' };
  const usd = { priceMillis: 9990, currency: 'usd' };

  it.each<[string, Record<string, unknown>, ReportEvent[]]>([
    ['SUBSCRIBED', priced, [
      { type: 'subscription', family: 'learning', store: 'apple' },
      { type: 'revenue', family: 'learning', kind: 'new', amount: 9.99 },
    ]],
    ['SUBSCRIBED', usd, [
      { type: 'subscription', family: 'learning', store: 'apple' },
      { type: 'unconverted', family: 'learning', currency: 'USD', amount: 9.99 },
    ]],
    ['DID_RENEW', priced, [{ type: 'revenue', family: 'learning', kind: 'renewal', amount: 9.99 }]],
    ['DID_RENEW', usd, [{ type: 'unconverted', family: 'learning', currency: 'USD', amount: 9.99 }]],
    ['REFUND', priced, [{ type: 'refund', family: 'learning', amount: 9.99 }]],
    ['REFUND', usd, [{ type: 'unconverted', family: 'learning', currency: 'USD', amount: -9.99 }]],
    // Le prix d'une demande n'est pas de l'argent rendu : seul REFUND le compte.
    ['REFUND_REQUESTED', priced, []],
    // Un refus ne rend rien : le prix n'est pas compté.
    ['REFUND_DECLINED', priced, []],
    ['RESUBSCRIBE', priced, [{ type: 'resubscribe', family: 'learning', amount: 9.99 }]],
    ['RECOVERED', usd, [
      { type: 'recovered', family: 'learning' },
      { type: 'unconverted', family: 'learning', currency: 'USD', amount: 9.99 },
    ]],
    ['SUBSCRIBED', { ...priced, b2b: true }, [{ type: 'cohort', family: 'learning', cohort: 'b2b_subscription' }]],
  ])('%s avec prix %o', (kind, extra, expected) => {
    expect(reportEventsOf(store(kind, extra))).toEqual(expected);
  });

  it('convertit un prix store par le convertisseur reçu', () => {
    const toEur = (amount: number, currency: string) => (currency === 'USD' ? amount / 2 : null);
    expect(reportEventsOf(store('DID_RENEW', usd), toEur)).toEqual([
      { type: 'revenue', family: 'learning', kind: 'renewal', amount: 5 },
    ]);
  });

  it('compte une notification orpheline comme les autres, et la signale', () => {
    expect(reportEventsOf(store('DID_RENEW', { store: 'google', orphan: true, ...priced }))).toEqual([
      { type: 'revenue', family: 'learning', kind: 'renewal', amount: 9.99 },
      { type: 'orphan', family: 'learning', store: 'google' },
    ]);
    expect(reportEventsOf(store('SUBSCRIBED', { orphan: true, sandbox: true }))).toEqual([]);
    // Une demande ou un refus orphelin compte comme orphelin, sans montant.
    for (const kind of ['REFUND_REQUESTED', 'REFUND_DECLINED']) {
      expect(reportEventsOf(store(kind, { orphan: true, ...priced }))).toEqual([
        { type: 'orphan', family: 'learning', store: 'apple' },
      ]);
    }
    const agg = aggregate(reportEventsOf(store('REFUND', { orphan: true, ...priced })));
    expect(agg.orphans).toEqual({ apple: 1, google: 0 });
    expect(agg.learning.refunds).toBe(9.99);
  });

  it('ignore le bac à sable', () => {
    expect(reportEventsOf(store('SUBSCRIBED', { sandbox: true }))).toEqual([]);
  });

  it.each(Object.keys(storeGolden.storeEventMeta))('%s, écrit par hub/api, est reconnu', (kind) => {
    expect(reportEventsOf(store(kind, priced))).not.toContainEqual(
      expect.objectContaining({ type: 'unrecognized' }),
    );
  });

  it.each(['constructor', 'toString', '__proto__'])('montre un type store hérité du prototype (%s) en non reconnu', (kind) => {
    expect(reportEventsOf(store(kind))).toEqual([
      { type: 'unrecognized', family: 'hub', bot: 'facts', excerpt: `store.event ${kind}` },
    ]);
  });

  it('montre un type store inconnu en non reconnu', () => {
    expect(reportEventsOf(store('NEW_KIND'))).toEqual([
      { type: 'unrecognized', family: 'hub', bot: 'facts', excerpt: 'store.event NEW_KIND' },
    ]);
  });
});

describe('document hors contrat', () => {
  it.each([
    ['champ requis absent', doc('billing.signal', { account: 'hub', signal: 'dunning' }), 'billing.signal hors contrat'],
    ['date en texte', { ...doc('account.signed_up', { userId: '0123456789abcdef01234567', language: 'FR' }), occurredAt: 'hier' }, 'account.signed_up hors contrat'],
    ['sans type', { _id: 'x' }, 'sans type hors contrat'],
    ['nul', null, 'sans type hors contrat'],
  ])('%s : ressort en non reconnu sous son type', (_name, document, excerpt) => {
    expect(reportEventsOf(document)).toEqual([{ type: 'unrecognized', family: 'hub', bot: 'facts', excerpt }]);
  });

  it('ignore un champ ajouté par hub/api', () => {
    const payment = doc('payment.succeeded', { ...hub, kind: 'trial_conversion', amount: 999, currency: 'eur', newField: 1 });
    expect(reportEventsOf(payment)).toEqual([{ type: 'trial_conversion', family: 'transcription' }]);
  });
});
