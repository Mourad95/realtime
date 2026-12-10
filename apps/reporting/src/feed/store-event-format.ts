/**
 * Les formats d'affichage du message d'une notification store. Repris de
 * `hub/api` (`services/slackAppNews.js`, `buildPayload`), qu'ils doivent
 * reproduire au caractère près : les fichiers dorés en sont générés
 * (`test/fixtures/store-event/generate.cjs`).
 */
import { own } from '../own';

export const escapeMrkdwn = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** `abcdef12…wxyz` (8 + 4) ; une chaîne de 14 caractères ou moins reste telle quelle. */
export function shortId(id: string | undefined): string {
  if (!id) return '—';
  return id.length <= 14 ? id : `${id.slice(0, 8)}…${id.slice(-4)}`;
}

const CURRENCY_SYMBOLS: Readonly<Record<string, string>> = {
  EUR: '€',
  USD: '$',
  GBP: '£',
  JPY: '¥',
  CHF: 'CHF',
  CAD: 'CA$',
  AUD: 'AU$',
  BRL: 'R$',
  MXN: 'MX$',
};

function formatCurrency(amount: number, currency: string | undefined, fractionDigits = 2): string {
  const fixed = amount.toFixed(fractionDigits).replace('.', ',');
  const code = (currency || 'EUR').toUpperCase();
  return `${fixed} ${own(CURRENCY_SYMBOLS, code) ?? code}`;
}

/** Un montant Stripe en unité mineure, avec les décimales de sa devise (ISO 4217 lu par `Intl` : 0 pour le yen, 3 pour le dinar koweïtien). */
export function formatMinorAmount(amount: number, currency: string): string {
  const digits = new Intl.NumberFormat('en', { style: 'currency', currency }).resolvedOptions().maximumFractionDigits ?? 2;
  return formatCurrency(amount / 10 ** digits, currency, digits);
}

/** Le montant du store tel quel ; le tarif de repli en euros, précédé de « ~ ». */
export function formatPrice(
  priceMillis: number | undefined,
  currency: string | undefined,
  priceSource: 'store' | 'list' | undefined,
): string {
  if (priceMillis === undefined || !Number.isFinite(priceMillis)) return '—';
  const amount = formatCurrency(priceMillis / 1000, currency);
  return priceSource === 'list' ? `~ ${amount}` : amount;
}

/** `fr_FR` / `fr-FR` → `fr · FR` ; `fr` → `FR`. */
export function formatLanguage(language: string | undefined): string {
  if (!language) return '—';
  const [first = '', second] = language.split(/[_-]/);
  return second ? `${first.toLowerCase()} · ${second.toUpperCase()}` : first.toUpperCase();
}

/** Jour et heure de Paris : le conteneur n'a pas de fuseau propre. */
export function formatDate(date: Date): string {
  return date.toLocaleString('fr-FR', {
    timeZone: 'Europe/Paris',
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

const DAY_MS = 24 * 3600_000;

/** L'ancienneté de l'abonnement, en jours, mois ou années ; null si la date est dans le futur. */
export function formatRelativeAge(from: Date | undefined, now: Date): string | null {
  if (!from) return null;
  const days = Math.floor((now.getTime() - from.getTime()) / DAY_MS);
  if (days < 0) return null;
  if (days < 1) return "moins d'1 jour";
  if (days === 1) return '1 jour';
  if (days < 30) return `${days} jours`;
  const months = Math.floor(days / 30);
  if (months === 1) return '1 mois';
  if (months < 12) return `${months} mois`;
  const years = Math.floor(months / 12);
  return years === 1 ? '1 an' : `${years} ans`;
}

/** Libellé du produit : `12` = annuel, `6` = semestre, sinon mensuel. */
export function productLabel(productId: string): string {
  if (productId.includes('12')) return 'Premium 12 mois';
  if (productId.includes('6')) return 'Premium 6 mois';
  return 'Premium 1 mois';
}

export function providerLabel(store: string): string {
  if (store === 'apple') return 'Apple App Store';
  if (store === 'google') return 'Google Play Store';
  return store || '—';
}
