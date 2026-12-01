/**
 * Agrège les événements du jour en trois blocs (hub, transcription,
 * apprentissage) et calcule les trois taux de conversion. Portage fidèle de
 * `slack-report/aggregate.gs`, vérifié par `golden.spec.ts` : mêmes compteurs,
 * mêmes arrondis, même ordre des clés (le Block Kit en dépend), à un écart voulu près : les
 * cartes cadeaux entrent dans le CA (`addGiftCard`).
 *
 * Les intentions de désabonnement (Stripe `cancel_scheduled` /
 * `cancel_withdrawn`, store `intention`) ont leurs propres compteurs, à part
 * des signaux et des risques (décision du 18/09).
 */
import type { Cohort, Family, OrphanStore, ReportEvent, ReportEventType, Risk } from './report-event';
import { own, setOwn } from '../own';

export interface AmountCounter {
  count: number;
  amount: number;
}

/** `refunds` n'apparaît qu'avec un remboursement : le solde se lit alors net. */
export interface UnconvertedCounter extends AmountCounter {
  refunds?: number;
}

export interface TrialCounter {
  started: number;
  converted: number;
}

export interface HubAggregate {
  signups: number;
  signupsByLang: Record<string, number>;
  subscriptions: number;
  revenue: number;
  refunds: number;
  net: number;
  oneShot: AmountCounter;
  giftCards: AmountCounter & { byProduct: Record<string, number> };
  disputes: number;
  rate: number | null;
}

interface FamilyCommon {
  revenue: number;
  refunds: number;
  unsubscribes: number;
  trials: TrialCounter;
  signals: Record<string, number>;
  intentions: number;
  intentionsWithdrawn: number;
  giftCards: AmountCounter;
  rate: number | null;
}

export interface TranscriptionAggregate extends FamilyCommon {
  firstUses: number;
  firstUsesByApp: Record<string, number>;
  subscriptions: number;
  subscriptionsByOffer: Record<string, number>;
}

export interface LearningAggregate extends FamilyCommon {
  firstUses: { mobile: number; web: number; unknown: number; total: number };
  subscriptions: { web: number; apple: number; google: number; total: number };
  resubscribes: AmountCounter;
  recovered: AmountCounter;
  refundsReversed: AmountCounter;
  risks: Record<Risk, number>;
  cohorts: Record<Cohort, number>;
}

export interface UnrecognizedEntry {
  bot: string;
  excerpt: string;
  count: number;
}

export interface Aggregate {
  hub: HubAggregate;
  transcription: TranscriptionAggregate;
  learning: LearningAggregate;
  unconverted: Record<string, UnconvertedCounter>;
  unrecognized: UnrecognizedEntry[];
  /** Notifications store sans compte rattaché, déjà comptées dans l'apprentissage. */
  orphans: Record<OrphanStore, number>;
  /**
   * Inscrits du jour qui ont aussi utilisé une app ce jour-là, en personnes
   * distinctes : par famille, et au Hub (une app ou plus). Absent des jours
   * enregistrés avant son ajout (2026-12).
   */
  sameDayActive: SameDayActive;
  /**
   * Remboursements du jour en nombre, par famille et au Hub (cartes sans
   * famille comprises) : un seul remboursement annuel peut faire bondir le
   * montant. Un échec de remboursement en déduit le montant sans se compter.
   * Absent des jours enregistrés avant son ajout (2026-12).
   */
  refundCount: FamilyCounts;
}

export interface FamilyCounts {
  transcription: number;
  learning: number;
  hub: number;
}

export type SameDayActive = FamilyCounts;

type AddedInDecember = 'sameDayActive' | 'refundCount';

/** Un agrégat relu de `daily_reports` : un jour enregistré avant décembre 2026 n'a ni `sameDayActive` ni `refundCount`. */
export type PastAggregate = Omit<Aggregate, AddedInDecember> & Partial<Pick<Aggregate, AddedInDecember>>;

/** Un jour relu de `daily_reports`. */
export interface PastDay {
  day: string;
  aggregate: PastAggregate;
}

type ActiveFamily = keyof Omit<SameDayActive, 'hub'>;

/**
 * Pendant l'agrégation, chaque non reconnu garde sa clé de regroupement, et
 * les comptes vus servent au calcul des actifs du jour.
 */
type Working = Omit<Aggregate, 'unrecognized' | 'sameDayActive'> & {
  unrecognized: (UnrecognizedEntry & { key: string })[];
  users: { signedUp: Set<string>; firstUsed: Record<ActiveFamily, Set<string>> };
};
type EventOf<T extends ReportEventType> = Extract<ReportEvent, { type: T }>;

const round2 = (x: number) => Math.round(x * 100) / 100;
const rateOf = (numerator: number, denominator: number) =>
  denominator > 0 ? Math.round((numerator / denominator) * 10000) / 100 : null;
const amountCounter = (): AmountCounter => ({ count: 0, amount: 0 });
const trialCounter = (): TrialCounter => ({ started: 0, converted: 0 });

function familyCommon(): FamilyCommon {
  return {
    revenue: 0,
    refunds: 0,
    unsubscribes: 0,
    trials: trialCounter(),
    signals: {},
    intentions: 0,
    intentionsWithdrawn: 0,
    giftCards: amountCounter(),
    rate: null,
  };
}

function emptyAggregate(): Working {
  return {
    hub: {
      signups: 0, signupsByLang: {}, subscriptions: 0, revenue: 0, refunds: 0, net: 0,
      oneShot: amountCounter(), giftCards: { ...amountCounter(), byProduct: {} }, disputes: 0, rate: null,
    },
    transcription: { ...familyCommon(), firstUses: 0, firstUsesByApp: {}, subscriptions: 0, subscriptionsByOffer: {} },
    learning: {
      ...familyCommon(),
      firstUses: { mobile: 0, web: 0, unknown: 0, total: 0 },
      subscriptions: { web: 0, apple: 0, google: 0, total: 0 },
      resubscribes: amountCounter(), recovered: amountCounter(), refundsReversed: amountCounter(),
      risks: { failed_rebill: 0, on_hold: 0, grace_expired: 0 },
      cohorts: { pass_culture_signup: 0, b2b_subscription: 0, b2b_trial: 0 },
    },
    unconverted: {},
    unrecognized: [],
    orphans: { apple: 0, google: 0 },
    refundCount: { transcription: 0, learning: 0, hub: 0 },
    users: { signedUp: new Set(), firstUsed: { transcription: new Set(), learning: new Set() } },
  };
}

/** Bloc d'une famille ; tout ce qui n'est pas l'apprentissage va à la transcription, comme l'Apps Script. */
const familyOf = (agg: Working, family: Family): FamilyCommon =>
  family === 'learning' ? agg.learning : agg.transcription;

const increment = (counts: Record<string, number>, key: string) => {
  setOwn(counts, key, (own(counts, key) ?? 0) + 1);
};

function addAmount(counter: AmountCounter, amount: number | undefined) {
  counter.count += 1;
  counter.amount = round2(counter.amount + (amount || 0));
}

/**
 * `count` = ventes du jour, `amount` = net. Une reprise (`payment_failure_refund`,
 * `payment_reversal`, montant négatif) n'est pas une vente : elle se déduit du montant sans
 * toucher au compte, même quand sa vente date d'un autre jour (le rendu montre alors un montant
 * à 0 vente). `unconverted` garde `addAmount` : il compte ses remboursements à part (`refunds`).
 */
function addSale(counter: AmountCounter, amount: number) {
  if (amount >= 0) counter.count += 1;
  counter.amount = round2(counter.amount + amount);
}

// `CH` : code historique du chinois émis par hub/api jusqu'au 25/09.
const LANG_ALIASES: Readonly<Record<string, string>> = { CH: 'ZH' };

function addSignup(agg: Working, event: EventOf<'signup'>) {
  agg.hub.signups += 1;
  if (event.userId) agg.users.signedUp.add(event.userId);
  increment(agg.hub.signupsByLang, own(LANG_ALIASES, event.lang) ?? event.lang);
}

function addFirstUse(agg: Working, event: EventOf<'first_use'>) {
  if (event.family === 'learning') {
    if (event.userId) agg.users.firstUsed.learning.add(event.userId);
    agg.learning.firstUses[event.surface || 'unknown'] += 1;
    agg.learning.firstUses.total += 1;
    return;
  }
  if (event.userId) agg.users.firstUsed.transcription.add(event.userId);
  agg.transcription.firstUses += 1;
  if (event.app) increment(agg.transcription.firstUsesByApp, event.app);
}

function addSubscription(agg: Working, event: EventOf<'subscription'>) {
  if (event.family === 'learning') {
    agg.learning.subscriptions[event.store] += 1;
    agg.learning.subscriptions.total += 1;
    return;
  }
  agg.transcription.subscriptions += 1;
  // Détail par offre : « OFFRE », ou « OFFRE App » quand l'app est connue.
  increment(agg.transcription.subscriptionsByOffer, event.app ? `${event.offer} ${event.app}` : String(event.offer));
}

function addRevenue(agg: Working, event: EventOf<'revenue'>) {
  const family = familyOf(agg, event.family);
  family.revenue = round2(family.revenue + event.amount);
  if (event.kind === 'one_shot') addSale(agg.hub.oneShot, event.amount);
}

/** Le remboursement d'une carte sans famille reste au Hub, comme sa vente (`addGiftCard`). */
function addRefund(agg: Working, event: EventOf<'refund'>) {
  if (event.amount > 0) agg.refundCount[event.family] += 1;
  if (event.family === 'hub') {
    agg.hub.refunds = round2(agg.hub.refunds + event.amount);
    return;
  }
  const family = familyOf(agg, event.family);
  family.refunds = round2(family.refunds + event.amount);
}

/**
 * Une carte vendue est un encaissement : elle entre dans le CA (écart voulu avec l'Apps Script,
 * qui la tenait à part). Le Hub garde le total ; la famille du produit en garde sa part.
 */
function addGiftCard(agg: Working, event: EventOf<'gift_card'>) {
  // Montant absent : la carte compte à 0 €, comme avec addAmount.
  const amount = event.amount || 0;
  addSale(agg.hub.giftCards, amount);
  if (amount >= 0) increment(agg.hub.giftCards.byProduct, event.product);
  if (event.family === 'hub') return;
  const family = agg[event.family];
  addSale(family.giftCards, amount);
  family.revenue = round2(family.revenue + amount);
}

function addSignal(agg: Working, event: EventOf<'signal'>) {
  if (event.family === 'hub') {
    if (event.signal === 'dispute') agg.hub.disputes += 1;
    return;
  }
  const family = familyOf(agg, event.family);
  if (event.signal === 'cancel_scheduled') family.intentions += 1;
  else if (event.signal === 'cancel_withdrawn') family.intentionsWithdrawn += 1;
  else increment(family.signals, event.signal);
}

function addRisk(agg: Working, event: EventOf<'risk'>) {
  if (event.risk === 'intention') agg.learning.intentions += 1;
  else agg.learning.risks[event.risk] += 1;
}

/** Montants hors CA faute de taux, cumulés par devise (montant d'origine, remboursements déduits). */
function addUnconverted(agg: Working, event: EventOf<'unconverted'>) {
  const counter: UnconvertedCounter = own(agg.unconverted, event.currency) ?? setOwn<UnconvertedCounter>(agg.unconverted, event.currency, amountCounter());
  addAmount(counter, event.amount);
  if (event.amount < 0) counter.refunds = (counter.refunds ?? 0) + 1;
}

/** Regroupe les non reconnus par (bot, extrait). */
function addUnrecognized(agg: Working, event: EventOf<'unrecognized'>) {
  const key = `${event.bot}|${event.excerpt}`;
  const existing = agg.unrecognized.find((entry) => entry.key === key);
  if (existing) existing.count += 1;
  else agg.unrecognized.push({ key, bot: event.bot, excerpt: event.excerpt, count: 1 });
}

const HANDLERS: { [T in ReportEventType]?: (agg: Working, event: EventOf<T>) => void } = {
  signup: addSignup,
  first_use: addFirstUse,
  subscription: addSubscription,
  unsubscribe: (agg, event) => {
    familyOf(agg, event.family).unsubscribes += 1;
  },
  revenue: addRevenue,
  refund: addRefund,
  refund_reversed: (agg, event) => addAmount(agg.learning.refundsReversed, event.amount),
  resubscribe: (agg, event) => addAmount(agg.learning.resubscribes, event.amount),
  recovered: (agg, event) => addAmount(agg.learning.recovered, event.amount),
  trial_start: (agg, event) => {
    familyOf(agg, event.family).trials.started += 1;
  },
  trial_conversion: (agg, event) => {
    familyOf(agg, event.family).trials.converted += 1;
  },
  cohort: (agg, event) => {
    agg.learning.cohorts[event.cohort] += 1;
  },
  gift_card: addGiftCard,
  signal: addSignal,
  risk: addRisk,
  unconverted: addUnconverted,
  unrecognized: addUnrecognized,
  orphan: (agg, event) => {
    agg.orphans[event.store] += 1;
  },
};

/** Inscrits du jour parmi les comptes d'une première utilisation du même jour. */
function sameDayActive({ signedUp, firstUsed }: Working['users']): SameDayActive {
  const counts: SameDayActive = { transcription: 0, learning: 0, hub: 0 };
  for (const user of signedUp) {
    const transcription = firstUsed.transcription.has(user);
    const learning = firstUsed.learning.has(user);
    counts.transcription += Number(transcription);
    counts.learning += Number(learning);
    counts.hub += Number(transcription || learning);
  }
  return counts;
}

/** Totaux dérivés (Hub = familles + cartes cadeaux sans famille, ventes et remboursements) et les trois taux de conversion. */
function finalize(agg: Working): Aggregate {
  const { hub, transcription, learning } = agg;
  const unassignedGiftCards = hub.giftCards.amount - transcription.giftCards.amount - learning.giftCards.amount;
  hub.revenue = round2(transcription.revenue + learning.revenue + unassignedGiftCards);
  hub.refunds = round2(hub.refunds + transcription.refunds + learning.refunds);
  hub.net = round2(hub.revenue - hub.refunds);
  agg.refundCount.hub += agg.refundCount.transcription + agg.refundCount.learning;
  hub.subscriptions = transcription.subscriptions + learning.subscriptions.total;
  hub.rate = rateOf(hub.subscriptions, hub.signups);
  transcription.rate = rateOf(transcription.subscriptions, transcription.firstUses);
  learning.rate = rateOf(learning.subscriptions.total, learning.firstUses.total);
  const { users, ...counters } = agg;
  return {
    ...counters,
    unrecognized: agg.unrecognized.map(({ bot, excerpt, count }) => ({ bot, excerpt, count })),
    sameDayActive: sameDayActive(users),
  };
}

/** Un type d'événement inconnu est ignoré, comme dans l'Apps Script. */
export function aggregate(events: readonly ReportEvent[]): Aggregate {
  const agg = emptyAggregate();
  for (const event of events) {
    const handler = own(HANDLERS as Readonly<Record<string, (agg: Working, event: ReportEvent) => void>>, event.type);
    handler?.(agg, event);
  }
  return finalize(agg);
}
