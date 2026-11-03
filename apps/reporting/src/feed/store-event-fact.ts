/**
 * Le fait `store.event` du journal (`hub/api`, `services/facts/storeFacts.ts`) :
 * une notification Apple ou Google annoncée dans #ltm-app-news. Lecteur
 * tolérant, comme `feed-fact.ts` : un champ ajouté par hub/api est ignoré, un
 * champ requis absent ou hors forme écarte le fait. Les champs d'affichage
 * sont tous facultatifs : un fait écrit avant leur ajout reste lisible.
 */
import { z } from 'zod';

export const STORE_EVENT_TYPE = 'store.event';

const short = (max: number) => z.string().min(1).max(max);
const brevo = z.object({
  fromListId: z.number().int().optional(),
  toListId: z.number().int().optional(),
  fromListName: short(200).optional(),
  toListName: short(200).optional(),
});
const isoDate = z.iso.datetime({ offset: true }).transform((value) => new Date(value));

export const storeEventSchema = z.object({
  _id: z.string().min(1),
  type: z.literal(STORE_EVENT_TYPE),
  occurredAt: z.date(),
  recordedAt: z.date(),
  payload: z.object({
    store: z.enum(['apple', 'google']),
    kind: short(64),
    externalEventId: short(200),
    sandbox: z.boolean(),
    userId: z.string().regex(/^[a-f0-9]{24}$/i).optional(),
    /** La langue telle que l'annonce la portait (`fr_FR`) ; `lang` n'en garde que la langue. */
    locale: short(16).optional(),
    lang: short(8).optional(),
    b2b: z.boolean().optional(),
    garUai: short(64).optional(),
    subtype: short(64).optional(),
    productId: short(200).optional(),
    priceMillis: z.number().optional(),
    currency: short(8).optional(),
    /** `list` : le tarif de repli, affiché « ~ ». */
    priceSource: z.enum(['store', 'list']).optional(),
    trial: z.boolean().optional(),
    state: short(32).optional(),
    autoRenewing: z.boolean().optional(),
    transactionId: short(2000).optional(),
    subscribedAt: isoDate.optional(),
    /** Le `consumptionRequestReason` Apple d'une demande de remboursement (`REFUND_REQUESTED`). */
    refundReason: short(64).optional(),
    brevo: brevo.optional(),
    /** Aucun compte ne porte l'achat : `userId` est absent. */
    orphan: z.boolean().optional(),
  }),
});

export type StoreEventFact = z.infer<typeof storeEventSchema>;

/** Le fait validé, ou null s'il sort du contrat. */
export function parseStoreEvent(document: unknown): StoreEventFact | null {
  const parsed = storeEventSchema.safeParse(document);
  return parsed.success ? parsed.data : null;
}
