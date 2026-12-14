/**
 * Le fait `giftcard.sold` du journal : une carte cadeau Gift Up vendue, annoncée dans
 * #ltm-app-news à la place du Zap Gift Up → Slack. hub/api l'écrit depuis la
 * PaymentIntent Stripe HUB (`services/facts/stripeBillingFacts.ts` § `giftCardSold`)
 * ou depuis le webhook Gift Up (`services/giftup/webhook.ts`, ventes payées hors
 * Stripe HUB comprises) ; une vente vue des deux côtés n'a qu'un fait, identifié
 * par sa commande Gift Up. Lecteur tolérant,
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
    /** Absent quand la source ne le dit pas : le webhook Gift Up ne porte pas le nombre de cartes de sa commande. */
    quantity: z.number().int().positive().optional(),
    /** Unité mineure de la devise (centimes), comme Stripe. */
    amount: z.number().int().positive(),
    currency: z.string().regex(/^[a-z]{3}$/),
    giftUpOrderId: z.string().min(1).max(200).optional(),
    /**
     * Le numéro lisible (« 10210 »), du webhook Gift Up ou du lien de carte de la
     * PaymentIntent. Un numéro hors forme ne coûte pas l'annonce : la ligne cite
     * alors l'id de la commande.
     */
    orderNumber: z.string().min(1).max(64).optional().catch(undefined),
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

/** Le nombre de cartes s'annonce s'il est connu ; sinon la vente est celle d'une commande. */
function cardsSold(quantity: number | undefined): string {
  if (quantity === undefined) return 'Commande de cartes cadeaux';
  return quantity > 1 ? `${quantity} cartes cadeaux vendues` : 'Carte cadeau vendue';
}

/** `🎁 Carte cadeau vendue *Carte Virtuose - 6 mois* sur *PianoGo* · 52,79 € 🎁`, puis la commande Gift Up. */
export function giftCardSoldText({ payload }: GiftCardSoldFact): string {
  const what = cardsSold(payload.quantity);
  const app = payload.title && appOf(payload.title);
  const title = payload.title ? ` *${escapeMrkdwn(payload.title)}*${app ? ` sur *${app}*` : ''}` : '';
  const orderRef = payload.orderNumber ?? payload.giftUpOrderId;
  const order = orderRef ? `\nCommande Gift Up ${escapeMrkdwn(orderRef)}` : '';
  return `🎁 ${what}${title} · ${formatMinorAmount(payload.amount, payload.currency)} 🎁${order}`;
}
