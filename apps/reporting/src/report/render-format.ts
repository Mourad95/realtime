/**
 * Briques Block Kit et formats du rapport du matin. Les blocs `table` et
 * `data_visualization` sont acceptés par le webhook entrant (essais du
 * 2026-12-01 dans un canal privé, réponse 200) ; une cellule vide y est
 * refusée (`invalid_blocks`), d'où le « — » de `table`.
 */
import { own } from '../own';

type RawCell = { type: 'raw_text'; text: string };
type ColumnSetting = { is_wrapped?: boolean; align?: 'left' | 'center' | 'right' };
type ChartPoint = { label: string; value: number };

export interface BarChart {
  type: 'bar';
  series: { name: string; data: ChartPoint[] }[];
  axis_config: { categories: string[]; x_label: string; y_label: string };
}

export type Block =
  | { type: 'header'; text: { type: 'plain_text'; text: string; emoji: true } }
  | { type: 'section'; text: { type: 'mrkdwn'; text: string } }
  | { type: 'section'; fields: { type: 'mrkdwn'; text: string }[] }
  | { type: 'divider' }
  | { type: 'context'; elements: { type: 'mrkdwn'; text: string }[] }
  | { type: 'table'; column_settings: ColumnSetting[]; rows: RawCell[][] }
  | { type: 'data_visualization'; title: string; chart: BarChart };

const SLACK_MAX_HEADER_TEXT_CHARS = 150;
const SLACK_SAFE_SECTION_CHARS = 3000 - 50;
// Espaces insécables, écrites en échappement : un caractère brut risque d'être
// aplati en espace par un outil. NNBSP : séparateur des milliers en français.
export const NBSP = '\u00A0';
export const NNBSP = '\u202F';
export const DASH = '—';
/** La référence de comparaison du rapport : moyenne des 7 jours précédents. */
export const MEAN_LABEL = `moy.${NBSP}7${NBSP}j`;

export const header = (text: string): Block => ({
  type: 'header',
  text: { type: 'plain_text', text: text.slice(0, SLACK_MAX_HEADER_TEXT_CHARS), emoji: true },
});

export const section = (markdown: string): Block => ({
  type: 'section',
  text: { type: 'mrkdwn', text: markdown.slice(0, SLACK_SAFE_SECTION_CHARS) },
});

const SLACK_MAX_FIELDS = 10;
const SLACK_SAFE_FIELD_CHARS = 2000 - 50;

/** Section en champs : Slack les range sur deux colonnes. */
export const fields = (texts: readonly string[]): Block => ({
  type: 'section',
  fields: texts.slice(0, SLACK_MAX_FIELDS).map((text) => ({ type: 'mrkdwn', text: text.slice(0, SLACK_SAFE_FIELD_CHARS) })),
});

export const context = (text: string): Block => ({
  type: 'context',
  elements: [{ type: 'mrkdwn', text: text.slice(0, SLACK_SAFE_SECTION_CHARS) }],
});

/** Première colonne (libellés) à la ligne, les autres alignées à droite. */
export function table(rows: readonly (readonly string[])[]): Block {
  const width = rows[0]?.length ?? 0;
  return {
    type: 'table',
    column_settings: [{ is_wrapped: true }, ...Array.from({ length: width - 1 }, () => ({ align: 'right' as const }))],
    rows: rows.map((row) => row.map((text) => ({ type: 'raw_text', text: text || DASH }))),
  };
}

const groupThousands = (digits: string) => digits.replace(/\B(?=(\d{3})+(?!\d))/g, NNBSP);
const sign = (x: number) => (x < 0 ? '-' : '');

/** « 1 068 » ; un nombre absent (jour enregistré avant l'ajout du compteur) donne « — ». */
export const fmtCount = (n: number | undefined) =>
  n === undefined ? DASH : `${sign(n)}${groupThousands(String(Math.abs(n)))}`;

/** « 1 068,12 » : arrondi au centime, sans « -0,00 ». */
export function fmtDecimal(amount: number): string {
  const cents = Math.round(amount * 100);
  const [int, dec] = (Math.abs(cents) / 100).toFixed(2).split('.');
  return `${sign(cents)}${groupThousands(int)},${dec}`;
}

/** « 1 068,12 € ». */
export const fmtEur = (amount: number) => `${fmtDecimal(amount)}${NBSP}€`;

/** « 9,4 » : une moyenne de compteurs, au dixième. */
export function fmtAverage(x: number): string {
  const tenths = Math.round(x * 10);
  const [int, dec] = (Math.abs(tenths) / 10).toFixed(1).split('.');
  return `${sign(tenths)}${groupThousands(int)},${dec}`;
}

const changePct = (current: number, base: number) => Math.round(((current - base) / base) * 100);

/** « +4 % » face à une base positive, `null` sinon. */
export function fmtPctChange(current: number, base: number): string | null {
  if (base <= 0) return null;
  const pct = changePct(current, base);
  return `${pct > 0 ? '+' : ''}${pct}${NBSP}%`;
}

/** « ↗ +4 % » face à une base positive, `null` sinon. */
export function fmtChange(current: number, base: number): string | null {
  const change = fmtPctChange(current, base);
  if (!change) return null;
  const pct = changePct(current, base);
  return `${pct > 0 ? '↗' : pct < 0 ? '↘' : '→'} ${change}`;
}

/** « 4,56 » pour 100 : un rapport de deux flux du jour, pas un taux de conversion ; « — » sans base. */
export const fmtPer100 = (numerator: number, denominator: number) =>
  denominator > 0 ? fmtDecimal((numerator / denominator) * 100) : DASH;

/** « +0,4 », « -2,3 », « 0,0 » : la moyenne d'un solde. */
export const fmtSignedAverage = (x: number) => `${Math.round(x * 10) > 0 ? '+' : ''}${fmtAverage(x)}`;

/** « +9 », « -10 », « 0 ». */
export const fmtSigned = (n: number) => (n > 0 ? `+${fmtCount(n)}` : fmtCount(n));

/** « 4,67 % », ou « — » quand le dénominateur est nul. */
export const fmtPct = (numerator: number, denominator: number, digits = 2) =>
  denominator > 0 ? `${((numerator / denominator) * 100).toFixed(digits).replace('.', ',')}${NBSP}%` : DASH;

// En français, 0 prend le singulier (« 0 abonné »).
export const plural = (count: number, singular: string, pluralForm = `${singular}s`) =>
  count <= 1 ? singular : pluralForm;

/**
 * Les `n` premières entrées par valeur décroissante, le reste résumé : « EN 136 ·
 * FR 79 · 13 autres 113 ». Une seule de reste s'affiche : « 1 autre 1 » ne dit rien.
 */
export function topEntries(counts: Readonly<Record<string, number>>, n = 3): string {
  const entries = Object.entries(counts)
    .filter(([, v]) => v > 0)
    .sort(([, a], [, b]) => b - a);
  const kept = entries.length === n + 1 ? entries.length : n;
  const shown = entries.slice(0, kept).map(([k, v]) => `${k}${NBSP}${v}`);
  const rest = entries.slice(kept);
  if (rest.length) shown.push(`${rest.length}${NBSP}${plural(rest.length, 'autre')}${NBSP}${rest.reduce((sum, [, v]) => sum + v, 0)}`);
  return shown.join(' · ');
}

const positiveKeys = (counts: Readonly<Record<string, number>>) => Object.keys(counts).filter((k) => counts[k] > 0);

const SIGNAL_LABELS: Readonly<Record<string, readonly [string, string]>> = {
  checkout_expired: ['checkout expiré', 'checkouts expirés'],
  cart_email_expired: ['relance panier expirée', 'relances panier expirées'],
  dunning: ['impayé', 'impayés'],
  payment_canceled: ['paiement annulé', 'paiements annulés'],
  subscription_failed: ['échec de souscription', 'échecs de souscription'],
  async_failed: ['échec de paiement différé', 'échecs de paiement différé'],
  paused: ['abonnement mis en pause', 'abonnements mis en pause'],
  resumed: ['reprise', 'reprises'],
};

/** « 95 checkouts expirés · 10 impayés » ; un signal inconnu garde sa clé. */
export const signalsList = (signals: Readonly<Record<string, number>>) =>
  positiveKeys(signals)
    .map((k) => {
      const [singular, pluralForm] = own(SIGNAL_LABELS, k) ?? [k, k];
      return `${signals[k]}${NBSP}${plural(signals[k], singular, pluralForm)}`;
    })
    .join(' · ');

/** Ventilation à ordre et libellés fixes, entrées à 0 filtrées. */
export const breakdown = <K extends string>(
  counts: Readonly<Record<NoInfer<K>, number>>,
  labels: Readonly<Record<K, string>>,
) =>
  (Object.keys(labels) as K[])
    .filter((k) => counts[k] > 0)
    .map((k) => `${labels[k]}${NBSP}${counts[k]}`)
    .join(' · ');

/** Échappe le texte inséré dans du mrkdwn Slack. */
export const escapeMrkdwn = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export const compact = (lines: readonly (string | null | undefined | false)[]): string[] =>
  lines.filter((l): l is string => typeof l === 'string' && l !== '');

const WEEKDAYS = ['dimanche', 'lundi', 'mardi', 'mercredi', 'jeudi', 'vendredi', 'samedi'] as const;
const weekdayOf = (day: string) => WEEKDAYS[new Date(`${day}T12:00:00Z`).getUTCDay()];

/** « lundi 30/11/2026 ». */
export const longDay = (day: string) => `${weekdayOf(day)} ${day.split('-').reverse().join('/')}`;

/** « 23/11 ». */
export const dayMonth = (day: string) => `${day.slice(8, 10)}/${day.slice(5, 7)}`;

/** « lun. 23/11 ». */
export const shortDay = (day: string) => `${weekdayOf(day).slice(0, 3)}. ${dayMonth(day)}`;
