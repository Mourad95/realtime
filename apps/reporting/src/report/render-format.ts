/**
 * Briques Block Kit et formats du rapport, portés de `slack-report/render.gs`
 * (vérifiés par `golden.spec.ts`).
 */
import type { AmountCounter, TrialCounter } from './aggregate';
import { own } from '../own';

export type Block =
  | { type: 'header'; text: { type: 'plain_text'; text: string; emoji: true } }
  | { type: 'section'; text: { type: 'mrkdwn'; text: string } }
  | { type: 'divider' }
  | { type: 'context'; elements: { type: 'mrkdwn'; text: string }[] };

const SLACK_MAX_HEADER_TEXT_CHARS = 150;
const SLACK_SAFE_SECTION_CHARS = 3000 - 50;
// Espace insécable, écrite en échappement : un caractère brut risque d'être
// aplati en espace par un outil. Slack mobile ne coupe pas entre un emoji et sa valeur.
export const NBSP = '\u00A0';

export const header = (text: string): Block => ({
  type: 'header',
  text: { type: 'plain_text', text: text.slice(0, SLACK_MAX_HEADER_TEXT_CHARS), emoji: true },
});

export const section = (markdown: string): Block => ({
  type: 'section',
  text: { type: 'mrkdwn', text: markdown.slice(0, SLACK_SAFE_SECTION_CHARS) },
});

export const divider = (): Block => ({ type: 'divider' });

export const context = (text: string): Block => ({ type: 'context', elements: [{ type: 'mrkdwn', text }] });

const decimal = (value: number) => value.toFixed(2).replace('.', ',');

export const fmtAmount = (amount: number) => `${decimal(amount)}€`;

/** « — » quand le dénominateur est nul. */
export const fmtRate = (rate: number | null) => (rate === null ? '—' : `${decimal(rate)} %`);

// En français, 0 prend le singulier (« 0 abonné »).
export const plural = (count: number, singular: string, pluralForm = `${singular}s`) =>
  count <= 1 ? singular : pluralForm;

export const metricLine = (emoji: string, count: number, singular: string, pluralForm?: string) =>
  `${emoji}${NBSP}*${count}* ${plural(count, singular, pluralForm)}`;

export const withDetail = (line: string, detail: string) => (detail ? `${line} (${detail})` : line);

const positiveKeys = (counts: Readonly<Record<string, number>>) => Object.keys(counts).filter((k) => counts[k] > 0);

/** « clé valeur · clé2 valeur2 », entrées à 0 filtrées (langues, apps, offres). */
export const entriesList = (counts: Readonly<Record<string, number>>) =>
  positiveKeys(counts)
    .map((k) => `${k}${NBSP}${counts[k]}`)
    .join(' · ');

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

/** Ventilation à ordre et emoji fixes, entrées à 0 filtrées. */
export const breakdown = <K extends string>(
  counts: Readonly<Record<NoInfer<K>, number>>,
  emojis: Readonly<Record<K, string>>,
) =>
  (Object.keys(emojis) as K[])
    .filter((k) => counts[k] > 0)
    .map((k) => `${emojis[k]}${NBSP}${counts[k]}`)
    .join(' · ');

/** « ⏸️ N intentions de désinscription (dont n retirées) », masquée si tout est à 0. */
export function intentionsLine(intentions: number, withdrawn: number): string | null {
  if (intentions === 0 && withdrawn === 0) return null;
  const label = plural(intentions, 'intention de désinscription', 'intentions de désinscription');
  const detail = withdrawn > 0 ? ` (dont ${withdrawn} ${plural(withdrawn, 'retirée', 'retirées')})` : '';
  return `⏸️${NBSP}*${intentions}* ${label}${detail}`;
}

export const unsubscribesLine = (count: number) =>
  count > 0 ? metricLine('👋', count, 'désabonnement effectif', 'désabonnements effectifs') : null;

/** Une reprise seule du jour (0 vente, montant négatif) reste affichée, à côté du CA qu'elle diminue. */
export const amountLine = (emoji: string, { count, amount }: AmountCounter, label: string, pluralForm?: string) =>
  count > 0 || amount !== 0 ? withDetail(metricLine(emoji, count, label, pluralForm), fmtAmount(amount)) : null;

export const giftCardsLine = (giftCards: AmountCounter) => amountLine('🎁', giftCards, 'carte cadeau', 'cartes cadeaux');

export function trialsLine(trials: TrialCounter): string | null {
  const parts: string[] = [];
  if (trials.started > 0) {
    parts.push(`🌱${NBSP}*${trials.started}* ${plural(trials.started, 'essai démarré', 'essais démarrés')}`);
  }
  if (trials.converted > 0) {
    parts.push(`💰${NBSP}*${trials.converted}* ${plural(trials.converted, 'converti', 'convertis')}`);
  }
  return parts.length ? parts.join(' / ') : null;
}

/** Échappe le texte inséré dans du mrkdwn Slack. */
export const escapeMrkdwn = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export const compact = (lines: readonly (string | null)[]): string[] => lines.filter((l): l is string => l !== null);
