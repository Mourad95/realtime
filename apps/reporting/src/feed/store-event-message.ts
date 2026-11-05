/**
 * Le message d'une notification Apple ou Google dans #ltm-app-news : le Block
 * Kit de `hub/api` (`services/slackAppNews.js`, `buildPayload`), reproduit
 * champ pour champ. Avec `FEED_STORE_EVENTS=true` et hub/api en `queue`
 * (`notifyAppNews` muet), le fil est le seul à annoncer ces notifications.
 *
 * La prod ne porte d'étiquette ni dans l'en-tête et le texte, ni dans le pied,
 * comme le reste du fil (retiré le 2026-11-05). Deux autres écarts voulus, parce que le fait
 * n'est pas l'objet de l'annonce :
 * l'e-mail est lu dans `users` au moment de poster (« — » si l'identifiant du
 * compte est absent ou inconnu), et la date du pied est celle de l'écriture
 * du fait, non celle de la réception.
 *
 * Une notification orpheline (aucun compte ne porte l'achat) n'avait pas de
 * message : hub/api ne l'annonçait pas. Son en-tête le dit.
 */
import { envPrefix } from '../config';
import type { SlackMessage } from '../slack/slack-webhook';
import { escapeMrkdwn, formatDate, formatLanguage, formatPrice, formatRelativeAge, productLabel, providerLabel, shortId } from './store-event-format';
import type { StoreEventFact } from './store-event-fact';

const COLORS = { GREEN: '#36a64f', YELLOW: '#f2c744', ORANGE: '#f29e44', RED: '#d93636' } as const;

interface EventMeta {
  emoji: string;
  title: string;
  color: string;
}

const EVENT_META: Readonly<Record<string, EventMeta>> = {
  FREEMIUM_SIGNUP: { emoji: '🆕', title: 'Nouvel inscrit freemium', color: COLORS.GREEN },
  TRIAL_START: { emoji: '🎁', title: 'Démarrage essai gratuit', color: COLORS.GREEN },
  SUBSCRIBED: { emoji: '🎉', title: 'Nouveau client payant', color: COLORS.GREEN },
  TRIAL_CONVERTED: { emoji: '💰', title: 'Conversion essai → payant', color: COLORS.GREEN },
  RESUBSCRIBE: { emoji: '🔄', title: 'Réabonnement', color: COLORS.GREEN },
  DID_RENEW: { emoji: '🔁', title: 'Renouvellement (rebill)', color: COLORS.GREEN },
  RECOVERED: { emoji: '✅', title: 'Récupération paiement', color: COLORS.GREEN },
  REFUND_DECLINED: { emoji: '🙅', title: 'Remboursement refusé', color: COLORS.GREEN },
  REFUND_REVERSED: { emoji: '↩️', title: 'Remboursement annulé', color: COLORS.GREEN },
  DID_FAIL_TO_RENEW: { emoji: '⚠️', title: 'Échec rebill (grace period)', color: COLORS.YELLOW },
  AUTO_RENEW_DISABLED: { emoji: '⏸️', title: 'Intention de désinscription', color: COLORS.YELLOW },
  PRICE_INCREASE_CONFIRMED: { emoji: '📈', title: 'Augmentation prix acceptée', color: COLORS.YELLOW },
  OFFER_REDEEMED: { emoji: '🎟️', title: 'Code promo utilisé', color: COLORS.YELLOW },
  RENEWAL_EXTENDED: { emoji: '⏰', title: 'Durée prolongée (admin)', color: COLORS.YELLOW },
  DID_CHANGE_RENEWAL_PREF: { emoji: '🔀', title: 'Changement produit prévu', color: COLORS.YELLOW },
  ON_HOLD: { emoji: '🛑', title: 'Account on hold', color: COLORS.ORANGE },
  REFUND: { emoji: '💸', title: 'Remboursement', color: COLORS.ORANGE },
  REFUND_REQUESTED: { emoji: '🙋', title: 'Demande de remboursement', color: COLORS.ORANGE },
  EXPIRED: { emoji: '😢', title: 'Désinscription effective', color: COLORS.RED },
  GRACE_PERIOD_EXPIRED: { emoji: '🚨', title: 'Grace period terminée', color: COLORS.RED },
  REVOKE: { emoji: '🚫', title: 'Révocation', color: COLORS.RED },
};

export interface StoreMessageContext {
  /** L'adresse du compte, lue dans `users` ; absente si le compte ne s'est pas résolu. */
  email: string | null;
  envTag: 'PROD' | 'PREPROD';
  now: Date;
}

type Payload = StoreEventFact['payload'];
type Field = { type: 'mrkdwn'; text: string };
const field = (text: string): Field => ({ type: 'mrkdwn', text });

/** Une notification sandbox porte `[PREPROD]` même en prod, comme `getEnvTag`. */
const envTagOf = (payload: Payload, ctx: StoreMessageContext): StoreMessageContext['envTag'] => (payload.sandbox ? 'PREPROD' : ctx.envTag);

function cohort(payload: Payload): { suffix: string; color: string | null; field: Field | null } {
  if (!payload.b2b) return { suffix: '', color: null, field: null };
  if (payload.garUai) {
    const uai = escapeMrkdwn(payload.garUai);
    return {
      suffix: ` · 🏫 B2B école UAI ${uai}`,
      color: COLORS.RED,
      field: field(`*🏫 Cohorte*\nB2B école\nUAI: \`${uai}\``),
    };
  }
  return { suffix: ' · 🏢 B2B', color: COLORS.ORANGE, field: field('*🏢 Cohorte*\nB2B (institutionnel)') };
}

function productFields(payload: Payload): Field[] {
  if (!payload.productId) return [];
  const trial = payload.trial ? ' (essai)' : '';
  return [
    field(`*💳 Produit*\n${productLabel(payload.productId)}${trial}\n\`${escapeMrkdwn(payload.productId)}\``),
    field(`*💰 Montant*\n${formatPrice(payload.priceMillis, payload.currency, payload.priceSource)}`),
  ];
}

/** Le `consumptionRequestReason` Apple ; une valeur inconnue s'affiche telle quelle. */
export const REFUND_REASON_LABELS: Readonly<Record<string, string>> = {
  UNINTENDED_PURCHASE: 'Achat non voulu',
  FULFILLMENT_ISSUE: 'Achat non reçu ou inutilisable',
  UNSATISFIED_WITH_PURCHASE: 'Client insatisfait',
  LEGAL: 'Motif légal',
  OTHER: 'Autre motif',
};

function refundReasonField({ refundReason }: Payload): Field[] {
  if (!refundReason) return [];
  const label = Object.hasOwn(REFUND_REASON_LABELS, refundReason) ? REFUND_REASON_LABELS[refundReason] : refundReason;
  return [field(`*🙋 Motif*\n${escapeMrkdwn(label)}`)];
}

function stateField(payload: Payload): Field[] {
  const parts: string[] = [];
  if (payload.autoRenewing !== undefined) parts.push(`auto-renew: ${payload.autoRenewing ? 'oui' : 'non'}`);
  if (payload.state) parts.push(`state: ${payload.state}`);
  return parts.length > 0 ? [field(`*🔄 État*\n${parts.join(' · ')}`)] : [];
}

function fieldsOf(payload: Payload, ctx: StoreMessageContext, cohortField: Field | null): Field[] {
  const fields = [
    field(`*👤 Email*\n${escapeMrkdwn(ctx.email || '—')}`),
    field(`*🆔 HUB userId*\n\`${shortId(payload.userId)}\``),
    ...(cohortField ? [cohortField] : []),
    ...productFields(payload),
    ...refundReasonField(payload),
    field(`*🌍 Locale*\n${formatLanguage(payload.locale ?? payload.lang)}`),
  ];
  if (payload.transactionId) {
    const label = payload.store === 'apple' ? '🍎 txId' : '🤖 purchaseToken';
    fields.push(field(`*${label}*\n\`${shortId(payload.transactionId)}\``));
  }
  fields.push(...stateField(payload));
  const age = formatRelativeAge(payload.subscribedAt, ctx.now);
  if (age) fields.push(field(`*📅 Abonné depuis*\n${age}`));
  return fields;
}

const nameOf = (name: string | undefined): string[] => (name ? [`(${name})`] : []);

function brevoText({ fromListId, toListId, fromListName, toListName }: NonNullable<Payload['brevo']>): string[] {
  if (fromListId && toListId) {
    const names = fromListName || toListName ? [`(${fromListName || '?'} → ${toListName || '?'})`] : [];
    return [`Liste ${fromListId} → ${toListId}`, ...names];
  }
  if (toListId) return [`Ajouté à la liste ${toListId}`, ...nameOf(toListName)];
  if (fromListId) return [`Retiré de la liste ${fromListId}`, ...nameOf(fromListName)];
  return [];
}

function brevoBlocks(brevo: NonNullable<Payload['brevo']>): object[] {
  const parts = brevoText(brevo);
  if (parts.length === 0) return [];
  return [{ type: 'divider' }, { type: 'section', text: { type: 'mrkdwn', text: `📝 *Brevo* — ${parts.join(' ')}` } }];
}

function footer(fact: StoreEventFact, envTag: StoreMessageContext['envTag']): object[] {
  const { payload } = fact;
  const parts = [payload.kind];
  if (payload.subtype) parts.push(payload.subtype);
  parts.push(formatDate(fact.recordedAt), `uuid ${shortId(payload.externalEventId)}`);
  if (envTag !== 'PROD') parts.push(`env ${envTag}`);
  return [{ type: 'divider' }, { type: 'context', elements: [{ type: 'mrkdwn', text: parts.join(' · ') }] }];
}

export function storeEventMessage(fact: StoreEventFact, ctx: StoreMessageContext): SlackMessage & { attachments: object[] } {
  const { payload } = fact;
  const meta = EVENT_META[payload.kind] ?? { emoji: 'ℹ️', title: payload.kind, color: COLORS.YELLOW };
  const envTag = envTagOf(payload, ctx);
  const { suffix, color, field: cohortField } = cohort(payload);
  const orphan = payload.orphan ? ' · 🔗 sans compte rattaché' : '';
  const header = `${meta.emoji} ${envPrefix(envTag)}${meta.title} · ${providerLabel(payload.store)}${suffix}${orphan}`;
  const blocks = [
    { type: 'header', text: { type: 'plain_text', text: header, emoji: true } },
    { type: 'divider' },
    { type: 'section', fields: fieldsOf(payload, ctx, cohortField) },
    ...(payload.brevo ? brevoBlocks(payload.brevo) : []),
    ...footer(fact, envTag),
  ];
  return {
    text: `${meta.emoji} ${envPrefix(envTag)}${meta.title} — ${ctx.email || '(no email)'}`,
    attachments: [{ color: color ?? meta.color, blocks }],
  };
}
