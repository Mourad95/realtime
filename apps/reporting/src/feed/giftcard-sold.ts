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
import { escapeMrkdwn, formatMinorAmount } from './store-event-format';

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

/** L'app des articles (titres joints par « , » dans hub/api), ou rien si le panier mêle les deux familles. */
function appOf(title: string): string | undefined {
  const families = new Set(title.split(', ').map(giftCardFamily));
  return families.size === 1 ? FAMILY_APPS[[...families][0]] : undefined;
}

/** `🎁 Carte cadeau vendue *Carte Virtuose - 6 mois* sur *PianoGo* · 52,79 € 🎁`, puis la commande Gift Up. */
export function giftCardSoldText({ payload }: GiftCardSoldFact): string {
  const what = payload.quantity > 1 ? `${payload.quantity} cartes cadeaux vendues` : 'Carte cadeau vendue';
  const app = payload.title && appOf(payload.title);
  const title = payload.title ? ` *${escapeMrkdwn(payload.title)}*${app ? ` sur *${app}*` : ''}` : '';
  const order = payload.giftUpOrderId ? `\nCommande Gift Up ${escapeMrkdwn(payload.giftUpOrderId)}` : '';
  return `🎁 ${what}${title} · ${formatMinorAmount(payload.amount, payload.currency)} 🎁${order}`;
}
