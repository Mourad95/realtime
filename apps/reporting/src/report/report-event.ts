/**
 * Les événements que compte le rapport du matin, sous la forme de
 * l'Apps Script `slack-report` (`rules.gs`), dont `aggregate.ts` est le
 * portage. Garder cette forme permet de vérifier le portage par des tests
 * dorés tant que l'Apps Script tourne (jusqu'à la bascule T3) ; seule leur
 * source change : les faits de hub/api au lieu des messages Slack.
 */
export type Family = 'hub' | 'transcription' | 'learning';
export type SubscriptionStore = 'web' | 'apple' | 'google';
export type Surface = 'mobile' | 'web' | 'unknown';
export type Cohort = 'pass_culture_signup' | 'b2b_subscription' | 'b2b_trial';
export type Risk = 'failed_rebill' | 'on_hold' | 'grace_expired';
export type OrphanStore = 'apple' | 'google';

type Of<T extends string, F extends Family = Family> = { type: T; family: F };

export type ReportEvent =
  /** `userId` : pour compter les inscrits actifs le jour même (absent des jours de l'Apps Script). */
  | (Of<'signup', 'hub'> & { lang: string; userId?: string })
  | (Of<'first_use'> & { app?: string; surface?: Surface; userId?: string })
  | (Of<'subscription'> & { store: SubscriptionStore; offer?: string; app?: string })
  | Of<'unsubscribe'>
  | (Of<'revenue'> & { amount: number; kind?: string })
  | (Of<'refund'> & { amount: number })
  | (Of<'refund_reversed'> & { amount?: number })
  | (Of<'resubscribe'> & { amount?: number })
  | (Of<'recovered'> & { amount?: number })
  | Of<'trial_start'>
  | Of<'trial_conversion'>
  | (Of<'cohort'> & { cohort: Cohort })
  | (Of<'gift_card'> & { product: string; amount?: number })
  | (Of<'signal'> & { signal: string })
  | (Of<'risk'> & { risk: Risk | 'intention' })
  /** Montant dans sa devise, négatif pour un remboursement. */
  | (Of<'unconverted'> & { currency: string; amount: number })
  | (Of<'orphan', 'learning'> & { store: OrphanStore })
  | (Of<'unrecognized'> & { bot: string; excerpt: string })
  | Of<'ignored'>;

export type ReportEventType = ReportEvent['type'];

/** Ce que le rapport n'a pas su compter, affiché sous la source (`bot`) qui l'a produit. */
/**
 * Un extrait, par définition : le texte vient parfois d'une donnée externe non bornée (type d'un
 * fait lu dans Mongo). Le couper ici, avec « … », évite que `context()` lève sur une ligne trop
 * longue et fasse tomber tout le rapport du jour (revue de la PR 4007, fil 30414).
 */
export const UNRECOGNIZED_EXCERPT_MAX = 120;
const clip = (text: string) => (text.length > UNRECOGNIZED_EXCERPT_MAX ? `${text.slice(0, UNRECOGNIZED_EXCERPT_MAX - 1)}…` : text);

export const unrecognized = (bot: string, excerpt: string): ReportEvent => ({
  type: 'unrecognized',
  family: 'hub',
  bot,
  excerpt: clip(excerpt),
});
