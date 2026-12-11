/**
 * D'un fait du journal aux événements du rapport. Les compteurs restent ceux
 * de l'Apps Script `slack-report` (règles `rules.gs` au commit a5054d5, ligne
 * de compatibilité store `text.gs` § `appendHubL1LegacyCompatLine`) ; les
 * écarts voulus sont listés dans `CLAUDE.md` § « Le rapport du matin ».
 *
 * Les montants store sont ceux des notifications (`apps/reporting/src/stores/`) ;
 * le CA Stripe vient des balance transactions (`apps/reporting/src/stripe/`).
 */
import { SUPERSEDED_REASON } from '../feed/feed-fact';
import { appOf, subscriptionLabels } from '../feed/feed-text';
import { storeEvents } from '../stores/store-events';
import { eurOnly, type ToEur } from '../stores/store-money';
import { parseReportFact, type FactOf, type ReportFact } from './report-fact';
import { unrecognized, type Family, type ReportEvent } from './report-event';

/** PianoGo est la seule app d'apprentissage (`rules.gs` § `familyOfApp`). */
const familyOfApp = (app: string | undefined): Family => (/^pianogo$/i.test(app ?? '') ? 'learning' : 'transcription');

function firstUse({ payload }: FactOf<'app.first_used'>): ReportEvent[] {
  const app = appOf(payload.app).name;
  const family = familyOfApp(app);
  const { userId } = payload;
  if (family !== 'learning') return [{ type: 'first_use', family, app, userId }];
  return [{ type: 'first_use', family, app, surface: payload.platform ?? 'unknown', userId }];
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

const typeOf = (document: unknown) => {
  const type = (document as { type?: unknown } | null)?.type;
  return typeof type === 'string' ? type : 'sans type';
};

function eventsOfFact(fact: ReportFact, toEur: ToEur): ReportEvent[] {
  switch (fact.type) {
    case 'account.signed_up':
      return [{ type: 'signup', family: 'hub', lang: fact.payload.language, userId: fact.payload.userId }];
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
      return storeEvents(fact, toEur);
  }
}

/**
 * Les événements d'un document du journal. Un document hors contrat n'est pas
 * jeté en silence : il ressort en « non reconnu » sous son type, comme un
 * message Slack illisible dans l'Apps Script (`events.gs` § `toEvents`). Les
 * prix store sont convertis par `toEur` (taux BCE du jour de Paris d'`occurredAt`).
 */
export function reportEventsOf(document: unknown, toEur: ToEur = eurOnly): ReportEvent[] {
  const fact = parseReportFact(document);
  return fact ? eventsOfFact(fact, toEur) : [unrecognized('facts', `${typeOf(document)} hors contrat`)];
}
