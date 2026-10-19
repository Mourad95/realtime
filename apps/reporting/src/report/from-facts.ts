/**
 * D'un fait du journal aux événements du rapport. Les compteurs restent ceux
 * de l'Apps Script `slack-report` (règles `rules.gs` au commit a5054d5, ligne
 * de compatibilité store `text.gs` § `appendHubL1LegacyCompatLine`) ; les
 * écarts voulus sont listés dans `CLAUDE.md` § « Le rapport du matin ».
 *
 * Aucun montant ici : CA, remboursements et montants store viennent des
 * balance transactions et des prix store (R6).
 */
import { SUPERSEDED_REASON } from '../feed/feed-fact';
import { appOf, subscriptionLabels } from '../feed/feed-text';
import { parseReportFact, type FactOf, type ReportFact } from './report-fact';
import type { Family, ReportEvent } from './report-event';

/** PianoGo est la seule app d'apprentissage (`rules.gs` § `familyOfApp`). */
const familyOfApp = (app: string | undefined): Family => (/^pianogo$/i.test(app ?? '') ? 'learning' : 'transcription');

function firstUse({ payload }: FactOf<'app.first_used'>): ReportEvent[] {
  const app = appOf(payload.app).name;
  const family = familyOfApp(app);
  if (family !== 'learning') return [{ type: 'first_use', family, app }];
  return [{ type: 'first_use', family, app, surface: payload.platform ?? 'unknown' }];
}

/** Offre et app telles que le fil les affiche et que `slack-report` les relit (casse haute). */
function subscriptionStarted(fact: FactOf<'subscription.started'>): ReportEvent[] {
  const { offer, app } = subscriptionLabels(fact);
  const event = { type: 'subscription', family: familyOfApp(app), store: 'web', offer: offer.trim().toUpperCase() } as const;
  return [app ? { ...event, app } : event];
}

function subscriptionEnded(fact: FactOf<'subscription.ended'>): ReportEvent[] {
  // Le fil ne poste pas un plan remplacé : ce n'est pas un départ.
  if (fact.payload.reason === SUPERSEDED_REASON) return [];
  return [{ type: 'unsubscribe', family: familyOfApp(subscriptionLabels(fact).app) }];
}

/**
 * HUB : le nouveau client est compté par `subscription.started` ; le paiement
 * n'ajoute que la conversion d'essai (Workflow « Conversion essai · HUB »).
 * Legacy : aucun fait de compte, le paiement compte l'abonné (« Nouveau
 * client payant · Webapp »), et la conversion d'essai compte aussi l'essai
 * converti (écart voulu : l'Apps Script ne comptait que l'abonné).
 */
function paymentSucceeded({ payload }: FactOf<'payment.succeeded'>): ReportEvent[] {
  const conversion: ReportEvent = { type: 'trial_conversion', family: payload.family };
  if (payload.account === 'hub') return payload.kind === 'trial_conversion' ? [conversion] : [];
  // Le compte legacy est tout entier d'apprentissage (hub/api `stripeBillingFacts.ts` § `familyOf`).
  const subscription: ReportEvent = { type: 'subscription', family: 'learning', store: 'web' };
  if (payload.kind === 'new') return [subscription];
  if (payload.kind === 'trial_conversion') return [subscription, conversion];
  return [];
}

/**
 * `ended` n'existe que pour le compte legacy, dont c'est le seul départ ; le
 * départ HUB est `subscription.ended`. Les signaux legacy sont comptés comme
 * ceux du HUB (écart voulu : l'Apps Script n'en lisait aucun).
 */
function billingSignal({ payload }: FactOf<'billing.signal'>): ReportEvent[] {
  if (payload.signal === 'ended') {
    return payload.account === 'legacy' ? [{ type: 'unsubscribe', family: 'learning' }] : [];
  }
  // Litige : compté au Hub, comme le Workflow « Litige · HUB » (signal à venir, hub/api PR 1146).
  if (payload.signal === 'dispute_opened') return [{ type: 'signal', family: 'hub', signal: 'dispute' }];
  return [{ type: 'signal', family: payload.family, signal: payload.signal }];
}

type StorePayload = FactOf<'store.event'>['payload'];

/**
 * Les types store et leur compteur, d'après la ligne de compatibilité de
 * `text.gs`. Un type à liste vide n'est pas compté : `DID_RENEW` et `REFUND`
 * n'ont qu'un montant (R6) ; les cinq derniers n'ont pas de ligne et
 * ressortaient en « non reconnus » (écart voulu : ils sont connus).
 */
const STORE_EVENTS: Readonly<Record<string, (payload: StorePayload) => ReportEvent[]>> = {
  TRIAL_START: ({ b2b }) => [
    b2b ? { type: 'cohort', family: 'learning', cohort: 'b2b_trial' } : { type: 'trial_start', family: 'learning' },
  ],
  SUBSCRIBED: ({ b2b, store }) => [
    b2b ? { type: 'cohort', family: 'learning', cohort: 'b2b_subscription' } : { type: 'subscription', family: 'learning', store },
  ],
  RESUBSCRIBE: () => [{ type: 'resubscribe', family: 'learning' }],
  RECOVERED: () => [{ type: 'recovered', family: 'learning' }],
  REFUND_REVERSED: () => [{ type: 'refund_reversed', family: 'learning' }],
  DID_FAIL_TO_RENEW: () => [{ type: 'risk', family: 'learning', risk: 'failed_rebill' }],
  ON_HOLD: () => [{ type: 'risk', family: 'learning', risk: 'on_hold' }],
  GRACE_PERIOD_EXPIRED: () => [{ type: 'risk', family: 'learning', risk: 'grace_expired' }],
  AUTO_RENEW_DISABLED: () => [{ type: 'risk', family: 'learning', risk: 'intention' }],
  EXPIRED: () => [{ type: 'unsubscribe', family: 'learning' }],
  DID_RENEW: () => [],
  REFUND: () => [],
  REVOKE: () => [],
  PRICE_INCREASE_CONFIRMED: () => [],
  OFFER_REDEEMED: () => [],
  RENEWAL_EXTENDED: () => [],
  DID_CHANGE_RENEWAL_PREF: () => [],
};

function storeEvent({ payload }: FactOf<'store.event'>): ReportEvent[] {
  // Le message d'un bac à sable portait « [PREPROD] », que le rapport ignorait.
  if (payload.sandbox) return [];
  const toEvents = STORE_EVENTS[payload.kind];
  return toEvents ? toEvents(payload) : [unrecognized(`store.event ${payload.kind}`)];
}

const unrecognized = (excerpt: string): ReportEvent => ({ type: 'unrecognized', family: 'hub', bot: 'facts', excerpt });

const typeOf = (document: unknown) => {
  const type = (document as { type?: unknown } | null)?.type;
  return typeof type === 'string' ? type : 'sans type';
};

function eventsOfFact(fact: ReportFact): ReportEvent[] {
  switch (fact.type) {
    case 'account.signed_up':
      return [{ type: 'signup', family: 'hub', lang: fact.payload.language }];
    case 'app.first_used':
      return firstUse(fact);
    case 'subscription.started':
      return subscriptionStarted(fact);
    case 'subscription.ended':
      return subscriptionEnded(fact);
    case 'payment.succeeded':
      return paymentSucceeded(fact);
    case 'subscription.trial_started':
      return [{ type: 'trial_start', family: fact.payload.family }];
    case 'billing.signal':
      return billingSignal(fact);
    case 'store.event':
      return storeEvent(fact);
  }
}

/**
 * Les événements d'un document du journal. Un document hors contrat n'est pas
 * jeté en silence : il ressort en « non reconnu » sous son type, comme un
 * message Slack illisible dans l'Apps Script (`events.gs` § `toEvents`).
 */
export function reportEventsOf(document: unknown): ReportEvent[] {
  const fact = parseReportFact(document);
  return fact ? eventsOfFact(fact) : [unrecognized(`${typeOf(document)} hors contrat`)];
}
