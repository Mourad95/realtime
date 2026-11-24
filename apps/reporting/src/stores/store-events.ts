/**
 * D'une notification store (fait `store.event`) aux événements du rapport :
 * compteurs de la ligne de compatibilité de `slack-report/text.gs`
 * (§ `appendHubL1LegacyCompatLine`), montants de `slack-report/rules.gs`
 * (règles `mobile_*`). Tout le store est d'apprentissage.
 *
 * Une notification orpheline (aucun compte ne porte l'achat) compte comme les
 * autres et ajoute un événement `orphan` : le rapport dit combien de
 * notifications n'ont pas trouvé leur compte (écart voulu, sans équivalent dans
 * l'Apps Script, qui ne les voyait pas).
 */
import type { FactOf } from '../report/report-fact';
import { own } from '../own';
import { unrecognized, type ReportEvent } from '../report/report-event';
import { storeMoney, type StoreMoney, type ToEur } from './store-money';

type StorePayload = FactOf<'store.event'>['payload'];
type Rule = (payload: StorePayload, money: StoreMoney) => ReportEvent[];

const eurOf = (money: StoreMoney) => (money && 'eur' in money ? money.eur : undefined);

/** Sans taux, le montant sort du CA mais reste affiché, dans sa devise. */
const unconvertedOf = (money: StoreMoney, sign = 1): ReportEvent[] =>
  money && 'unconverted' in money
    ? [{ type: 'unconverted', family: 'learning', ...money.unconverted, amount: sign * money.unconverted.amount }]
    : [];

/** Un compteur qui porte son montant quand il est converti. */
const counted =
  (type: 'resubscribe' | 'recovered' | 'refund_reversed'): Rule =>
  (_payload, money) => {
    const eur = eurOf(money);
    return [{ type, family: 'learning', ...(eur === undefined ? {} : { amount: eur }) }, ...unconvertedOf(money)];
  };

/**
 * Un renouvellement ou un remboursement n'est qu'un montant : sans prix, il
 * ressort en « non reconnu » au lieu de disparaître.
 */
const amountOnly =
  (kind: string, toEvent: (eur: number) => ReportEvent, sign = 1): Rule =>
  (_payload, money) => {
    if (!money) return [unrecognized('facts', `store.event ${kind} sans prix`)];
    const eur = eurOf(money);
    return eur === undefined ? unconvertedOf(money, sign) : [toEvent(eur)];
  };

function subscribed({ b2b, store }: StorePayload, money: StoreMoney): ReportEvent[] {
  // Une cohorte B2B ne compte pas dans le CA (règle `mobile_b2b_subscription`).
  if (b2b) return [{ type: 'cohort', family: 'learning', cohort: 'b2b_subscription' }];
  const eur = eurOf(money);
  return [
    { type: 'subscription', family: 'learning', store },
    ...(eur === undefined ? [] : [{ type: 'revenue', family: 'learning', kind: 'new', amount: eur } as const]),
    ...unconvertedOf(money),
  ];
}

const none: Rule = () => [];

/**
 * Les types store et leurs événements. `none` déclare un type connu sans
 * compteur ni montant : sans entrée, il ressortirait en « non reconnu ».
 */
const STORE_RULES: Readonly<Record<string, Rule>> = {
  TRIAL_START: ({ b2b }) => [
    b2b ? { type: 'cohort', family: 'learning', cohort: 'b2b_trial' } : { type: 'trial_start', family: 'learning' },
  ],
  SUBSCRIBED: subscribed,
  RESUBSCRIBE: counted('resubscribe'),
  RECOVERED: counted('recovered'),
  REFUND_REVERSED: counted('refund_reversed'),
  DID_RENEW: amountOnly('DID_RENEW', (eur) => ({ type: 'revenue', family: 'learning', kind: 'renewal', amount: eur })),
  // Non converti, un remboursement se déduit des ventes de sa devise.
  REFUND: amountOnly('REFUND', (eur) => ({ type: 'refund', family: 'learning', amount: eur }), -1),
  // Une demande n'est pas un remboursement : REFUND, s'il vient, portera le montant.
  REFUND_REQUESTED: none,
  // Apple a refusé la demande : rien n'est rendu, l'abonnement continue.
  REFUND_DECLINED: none,
  DID_FAIL_TO_RENEW: () => [{ type: 'risk', family: 'learning', risk: 'failed_rebill' }],
  ON_HOLD: () => [{ type: 'risk', family: 'learning', risk: 'on_hold' }],
  GRACE_PERIOD_EXPIRED: () => [{ type: 'risk', family: 'learning', risk: 'grace_expired' }],
  AUTO_RENEW_DISABLED: () => [{ type: 'risk', family: 'learning', risk: 'intention' }],
  EXPIRED: () => [{ type: 'unsubscribe', family: 'learning' }],
  REVOKE: none,
  PRICE_INCREASE_CONFIRMED: none,
  OFFER_REDEEMED: none,
  RENEWAL_EXTENDED: none,
  DID_CHANGE_RENEWAL_PREF: none,
};

export function storeEvents({ payload, occurredAt }: FactOf<'store.event'>, toEur: ToEur): ReportEvent[] {
  // Le message d'un bac à sable portait « [PREPROD] », que le rapport ignorait.
  if (payload.sandbox) return [];
  const rule = own(STORE_RULES, payload.kind);
  if (!rule) return [unrecognized('facts', `store.event ${payload.kind}`)];
  const events = rule(payload, storeMoney(payload, occurredAt, toEur));
  return payload.orphan ? [...events, { type: 'orphan', family: 'learning', store: payload.store }] : events;
}
