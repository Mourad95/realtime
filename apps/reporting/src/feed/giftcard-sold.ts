/**
 * Le fait `giftcard.sold` du journal (`hub/api`, `services/facts/stripeBillingFacts.ts`
 * § `giftCardSold`) : une carte cadeau Gift Up encaissée sur le compte Stripe HUB,
 * annoncée dans #ltm-app-news à la place du Zap Gift Up → Slack. Lecteur tolérant,
 * comme `store-event-fact.ts` : un champ ajouté par hub/api est ignoré, un champ
 * requis absent ou hors forme écarte le fait.
 *
 * Le rapport du matin ne lit pas ce fait : il compte les cartes par les balance
 * transactions (`stripe/balance-line.ts`).
 */
import { z } from 'zod';
import { giftCardFamily } from '../stripe/attribute';
import { escapeMrkdwn, formatPrice } from './store-event-format';

export const GIFT_CARD_SOLD_TYPE = 'giftcard.sold';

const giftCardSoldSchema = z.object({
  _id: z.string().min(1),
  type: z.literal(GIFT_CARD_SOLD_TYPE),
  occurredAt: z.date(),
  recordedAt: z.date(),
  payload: z.object({
    title: z.string().min(1).max(200).optional(),
    quantity: z.number().int().positive(),
    /** Unité mineure de la devise (centimes), comme Stripe. */
    amount: z.number().int().positive(),
    currency: z.string().regex(/^[a-z]{3}$/),
    giftUpOrderId: z.string().min(1).max(200).optional(),
  }),
});

export type GiftCardSoldFact = z.infer<typeof giftCardSoldSchema>;

/** Le fait validé, ou null s'il sort du contrat. */
export function parseGiftCardSold(document: unknown): GiftCardSoldFact | null {
  const parsed = giftCardSoldSchema.safeParse(document);
  return parsed.success ? parsed.data : null;
}

const FAMILY_APPS = { learning: 'PianoGo', transcription: 'GalaxyConvert' } as const;

/** Millièmes par unité mineure, d'après l'exposant ISO 4217 que donne `Intl` (0 pour le yen, 3 pour le dinar koweïtien). */
const millisPerMinorUnit = (currency: string) =>
  10 ** (3 - (new Intl.NumberFormat('en', { style: 'currency', currency }).resolvedOptions().maximumFractionDigits ?? 2));

/** `🎁 Carte cadeau vendue *Carte Virtuose - 6 mois* sur *PianoGo* · 52,79 € 🎁`, puis la commande Gift Up. */
export function giftCardSoldText({ payload }: GiftCardSoldFact): string {
  const what = payload.quantity > 1 ? `${payload.quantity} cartes cadeaux vendues` : 'Carte cadeau vendue';
  const title = payload.title ? ` *${escapeMrkdwn(payload.title)}* sur *${FAMILY_APPS[giftCardFamily(payload.title)]}*` : '';
  // `formatPrice` lit des millièmes, comme les prix des stores.
  const price = formatPrice(payload.amount * millisPerMinorUnit(payload.currency), payload.currency, 'store');
  const order = payload.giftUpOrderId ? `\nCommande Gift Up ${escapeMrkdwn(payload.giftUpOrderId)}` : '';
  return `🎁 ${what}${title} · ${price} 🎁${order}`;
}
