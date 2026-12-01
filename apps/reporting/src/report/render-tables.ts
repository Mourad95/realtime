/**
 * Les deux tableaux du rapport, dans l'ordre du parcours client : d'abord
 * de l'inscription à l'abonnement, puis l'argent et les départs. Colonnes Hub,
 * moyenne du Hub sur les 7 jours précédents quand `daily_reports` les a tous,
 * puis Transcription et Apprentissage : le Hub se lit à côté de sa moyenne
 * (Dimitri, 2026-12-01). Sur Android, la colonne des libellés prend presque
 * tout l'écran et ne reste pas fixe au défilement : `table` n'a aucun réglage
 * de largeur ni de colonne figée. Limite acceptée, essai sans tableau à part
 * (Task 650). Un seul jour de référence est
 * bruité (désabonnements : 6 le 2026-11-23, 24 le 2026-11-30). Au plus 8
 * lignes par tableau : au-delà, Slack sur ordinateur coupe le tableau d'un
 * fondu (essai du 2026-12-01).
 */
import type { Aggregate, PastAggregate } from './aggregate';
import { own } from '../own';
import { DASH, NBSP, fmtAverage, fmtCount, fmtEur, fmtPct, fmtPer100, fmtSigned, fmtSignedAverage, plural, table, type Block } from './render-format';

/** Valeurs Transcription, Apprentissage, Hub d'une ligne. */
type Values = readonly [string, string, string];
type Num = (agg: PastAggregate) => number;
export type Kind = 'count' | 'eur';
/** Le sens où l'indicateur va mal. */
type Direction = 'up' | 'down';

export interface Row {
  label: string;
  values: (agg: PastAggregate) => Values;
  /** La cellule « Moy. 7 j » sur les jours précédents. */
  mean: (days: readonly PastAggregate[]) => string;
  /** Valeur Hub surveillée par `render-alerts.ts`, dans le sens où elle va mal. */
  watch?: Watch;
}

interface Watch {
  of: Num;
  kind: Kind;
  worse: Direction;
  /** Nom dans l'alerte, s'il diffère du libellé de la ligne. */
  label?: string;
  /** Valeur du jour dans l'alerte, si elle dit plus que le montant. */
  shown?: (agg: PastAggregate) => string;
  /** Condition du jour sans laquelle l'écart n'alerte pas. */
  eligible?: (agg: PastAggregate) => boolean;
}

/**
 * Sous cette moyenne des 7 jours, un écart relatif ne s'affiche ni ne s'alerte :
 * 1 contre 3 ferait +200 % (seuil choisi par Dimitri le 2026-12-01, commun à la
 * grille et aux alertes). Le même pour les euros : aucun seuil propre aux
 * montants avant d'avoir regardé leur historique (décision du 2026-12-01).
 */
export const MIN_MEAN = 5;

/** Moyenne sur les jours précédents : cellule « Moy. 7 j », chiffres clés et alertes. */
export const avg = (days: readonly PastAggregate[], of: Num) => days.reduce((total, day) => total + of(day), 0) / days.length;
const total = (days: readonly PastAggregate[], of: Num) => days.reduce((sum, day) => sum + of(day), 0);
export const fmtValue = (kind: Kind, n: number) => (kind === 'eur' ? fmtEur(n) : fmtCount(n));
export const fmtMean = (kind: Kind, n: number) => (kind === 'eur' ? fmtEur(n) : fmtAverage(n));

interface Columns {
  t: Num;
  l: Num;
  /** Par défaut, la somme des familles. */
  hub?: Num;
}

/** Ligne de compteurs ou de montants ; surveillée si `worse` dit dans quel sens elle va mal. */
function numberRow(label: string, kind: Kind, { t, l, hub = (agg) => t(agg) + l(agg) }: Columns, worse?: Direction): Row {
  return {
    label,
    values: (agg) => [fmtValue(kind, t(agg)), fmtValue(kind, l(agg)), fmtValue(kind, hub(agg))],
    mean: (days) => fmtMean(kind, avg(days, hub)),
    ...(worse ? { watch: { of: hub, kind, worse } } : {}),
  };
}

/** Un signal Stripe par famille, Hub = somme ; va mal en hausse. */
const signalRow = (label: string, key: string) =>
  numberRow(
    label,
    'count',
    { t: (agg) => own(agg.transcription.signals, key) ?? 0, l: (agg) => own(agg.learning.signals, key) ?? 0 },
    'up',
  );

/** « 232 (50,1 %) » : part des inscrits du jour ; « — » pour un jour d'avant le compteur. */
const SAME_DAY_ACTIVE: Row = {
  label: 'Activation J0',
  values: ({ sameDayActive: active, hub }) => {
    if (!active) return [DASH, DASH, DASH];
    const cell = (n: number) => `${fmtCount(n)} (${fmtPct(n, hub.signups, 1)})`;
    return [cell(active.transcription), cell(active.learning), cell(active.hub)];
  },
  mean: (days) => {
    if (days.some((day) => !day.sameDayActive)) return DASH;
    const active = (day: PastAggregate) => day.sameDayActive?.hub ?? 0;
    return `${fmtAverage(avg(days, active))} (${fmtPct(total(days, active), total(days, (day) => day.hub.signups), 1)})`;
  },
};

const firstUses: Num = ({ transcription: t, learning: l }) => t.firstUses + l.firstUses.total;

/**
 * Abonnements pour 100 premières utilisations, Hub compris (décisions du
 * 2026-12-01) ; moyenne = sommes rapportées. Deux flux du même jour : les
 * abonnés ne sont pas forcément ceux des premières utilisations, d'où l'absence
 * de « % », qui le ferait lire comme un taux de conversion.
 */
const CONVERSION: Row = {
  label: 'Abonnements / 100 premières utilisations',
  values: ({ transcription: t, learning: l, hub }) => [
    fmtPer100(t.subscriptions, t.firstUses),
    fmtPer100(l.subscriptions.total, l.firstUses.total),
    fmtPer100(hub.subscriptions, t.firstUses + l.firstUses.total),
  ],
  mean: (days) => fmtPer100(total(days, (day) => day.hub.subscriptions), total(days, firstUses)),
};

/** Abonnements du jour moins désabonnements, toutes familles. */
export const net: Num = ({ hub, transcription: t, learning: l }) => hub.subscriptions - t.unsubscribes - l.unsubscribes;

const BALANCE: Row = {
  label: 'Solde d’abonnements',
  values: (agg) => [
    fmtSigned(agg.transcription.subscriptions - agg.transcription.unsubscribes),
    fmtSigned(agg.learning.subscriptions.total - agg.learning.unsubscribes),
    fmtSigned(net(agg)),
  ],
  mean: (days) => fmtSignedAverage(avg(days, net)),
};

/**
 * « 133,81 € (2) » : montant et nombre, le nombre dans le libellé de la ligne ;
 * en toutes lettres, la cellule élargissait le tableau (essai K). Le montant
 * seul pour un jour d'avant le compteur.
 */
const refundCell = (amount: number, count: number | undefined) => (count ? `${fmtEur(amount)} (${count})` : fmtEur(amount));
const hubRefunds: Num = ({ hub }) => hub.refunds;
/** Un remboursement isolé, souvent un geste du SAV, n'alerte pas (décision du 2026-12-01). */
const REFUNDS_MIN_COUNT = 2;

const REFUNDS: Row = {
  label: 'Remboursements (€ / nb)',
  values: ({ hub, transcription: t, learning: l, refundCount: n }) => [
    refundCell(t.refunds, n?.transcription),
    refundCell(l.refunds, n?.learning),
    refundCell(hub.refunds, n?.hub),
  ],
  mean: (days) => fmtEur(avg(days, hubRefunds)),
  watch: {
    of: hubRefunds,
    kind: 'eur',
    worse: 'up',
    label: 'Remboursements',
    shown: ({ hub, refundCount }) => refundCell(hub.refunds, refundCount?.hub),
    eligible: ({ refundCount }) => (refundCount?.hub ?? 0) >= REFUNDS_MIN_COUNT,
  },
};

export const JOURNEY: readonly Row[] = [
  {
    label: 'Inscriptions',
    values: ({ hub }) => [DASH, DASH, fmtCount(hub.signups)],
    mean: (days) => fmtAverage(avg(days, (day) => day.hub.signups)),
    watch: { of: ({ hub }) => hub.signups, kind: 'count', worse: 'down' },
  },
  numberRow(
    'Premières utilisations',
    'count',
    { t: ({ transcription: t }) => t.firstUses, l: ({ learning: l }) => l.firstUses.total },
    'down',
  ),
  SAME_DAY_ACTIVE,
  numberRow('Essais démarrés', 'count', { t: ({ transcription: t }) => t.trials.started, l: ({ learning: l }) => l.trials.started }, 'down'),
  // Session Stripe Checkout expirée sans paiement ; « paniers expirés » se confondait avec les relances panier du détail.
  signalRow('Paiements abandonnés', 'checkout_expired'),
  numberRow(
    'Nouveaux abonnements',
    'count',
    { t: ({ transcription: t }) => t.subscriptions, l: ({ learning: l }) => l.subscriptions.total, hub: ({ hub }) => hub.subscriptions },
    'down',
  ),
  CONVERSION,
];

export const MONEY: readonly Row[] = [
  // Le brut et les remboursements sont surveillés, pas le net : un gros remboursement prendrait
  // sinon deux lignes d'alerte pour une seule cause (revue de la PR 4000, 2026-12-01).
  numberRow(
    'Encaissé brut',
    'eur',
    { t: ({ transcription: t }) => t.revenue, l: ({ learning: l }) => l.revenue, hub: ({ hub }) => hub.revenue },
    'down',
  ),
  REFUNDS,
  numberRow('Encaissé net', 'eur', {
    t: ({ transcription: t }) => t.revenue - t.refunds,
    l: ({ learning: l }) => l.revenue - l.refunds,
    hub: ({ hub }) => hub.net,
  }),
  signalRow('Impayés en relance', 'dunning'),
  numberRow('Intentions de résiliation', 'count', { t: ({ transcription: t }) => t.intentions, l: ({ learning: l }) => l.intentions }, 'up'),
  numberRow('Désabonnements', 'count', { t: ({ transcription: t }) => t.unsubscribes, l: ({ learning: l }) => l.unsubscribes }, 'up'),
  BALANCE,
];

/** `previous` : les 7 jours qui précèdent le rapport, ou vide s'il en manque un. */
function rowsTable(rows: readonly Row[], agg: PastAggregate, previous: readonly PastAggregate[]): Block {
  const withMean = previous.length > 0;
  const head = ['Indicateur', 'Hub', ...(withMean ? [`Moy. ${previous.length} j`] : []), 'Transcr.', 'Appr.'];
  const body = rows.map((row) => {
    const [t, l, hub] = row.values(agg);
    return [row.label, hub, ...(withMean ? [row.mean(previous)] : []), t, l];
  });
  return table([head, ...body]);
}

export const journeyTable = (agg: PastAggregate, previous: readonly PastAggregate[]) => rowsTable(JOURNEY, agg, previous);
export const moneyTable = (agg: PastAggregate, previous: readonly PastAggregate[]) => rowsTable(MONEY, agg, previous);

const hubSignal = (agg: PastAggregate, key: string) => (own(agg.transcription.signals, key) ?? 0) + (own(agg.learning.signals, key) ?? 0);
const counted = (n: number, singular: string, pluralForm: string) => `${fmtCount(n)}${NBSP}${plural(n, singular, pluralForm)}`;
// En lettres à 0 et 1 : « 1 1re utilisation » collait deux chiffres (fil 30354).
const firstUsesCount = (n: number) =>
  n === 0 ? `aucune${NBSP}1re utilisation` : n === 1 ? `une${NBSP}1re utilisation` : `${fmtCount(n)}${NBSP}1res utilisations`;

/*
 * Sous-titres des tableaux repliés : deux chiffres du Hub que la grille ne
 * montre pas, le plus utile d'abord. Abrégés plutôt que coupés : sur Android,
 * Slack tronque le sous-titre vers 34 caractères (« 307 premières utilisations
 * · Acti… », capture du 2026-12-01) ; libellés choisis par Dimitri le même jour,
 * sans changer le sens (premières utilisations, intentions de résiliation).
 * Les impayés et les intentions sont aussi surveillés : un jour d'alerte, ils
 * figurent dans les deux.
 */
export const journeySummary = (agg: Aggregate) =>
  [`J0${NBSP}${fmtPct(agg.sameDayActive.hub, agg.hub.signups, 1)}`, firstUsesCount(firstUses(agg))].join(' · ');

export const moneySummary = (agg: Aggregate) =>
  [
    counted(hubSignal(agg, 'dunning'), 'impayé', 'impayés'),
    counted(agg.transcription.intentions + agg.learning.intentions, 'intent. de résil.', 'intent. de résil.'),
  ].join(' · ');
