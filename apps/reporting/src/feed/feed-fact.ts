/**
 * Les faits que le fil annonce, lus dans le journal `facts` de hub/api
 * (`hub/api/services/facts/accountFacts.ts`, schéma producteur). Lecteur
 * tolérant : un champ ajouté par hub/api est ignoré, un champ requis absent
 * ou hors forme écarte le fait.
 */
import { z } from 'zod';

export const FEED_FACT_TYPES = [
  'account.signed_up',
  'app.first_used',
  'subscription.started',
  'subscription.ended',
] as const;

/** Une fin d'abonnement remplacé par un autre plan n'est pas un départ. */
export const SUPERSEDED_REASON = 'superseded';

const userId = z.string().regex(/^[a-f0-9]{24}$/i);
const language = z.string().regex(/^[A-Z]{2,3}(-[A-Z0-9]{2,8})*$/);
const label = z.string().min(1).max(64);
const offer = {
  offerType: z.enum(['solo', 'galaxy', 'universe']),
  service: label.optional(),
  offerLabel: label.optional(),
};
const envelope = { _id: z.string().min(1), occurredAt: z.date(), recordedAt: z.date() };

export const feedFactSchema = z.discriminatedUnion('type', [
  z.object({ ...envelope, type: z.literal('account.signed_up'), payload: z.object({ userId, language }) }),
  z.object({
    ...envelope,
    type: z.literal('app.first_used'),
    payload: z.object({ userId, language, app: label, platform: z.enum(['mobile', 'web']).optional() }),
  }),
  z.object({ ...envelope, type: z.literal('subscription.started'), payload: z.object({ userId, language, ...offer }) }),
  z.object({
    ...envelope,
    type: z.literal('subscription.ended'),
    payload: z.object({ userId, language, reason: label, ...offer }),
  }),
]);

export type FeedFact = z.infer<typeof feedFactSchema>;
export type SubscriptionFact = Extract<FeedFact, { type: 'subscription.started' | 'subscription.ended' }>;

/** Le fait validé, ou null s'il sort du contrat. */
export function parseFeedFact(document: unknown): FeedFact | null {
  const parsed = feedFactSchema.safeParse(document);
  return parsed.success ? parsed.data : null;
}
