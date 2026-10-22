/**
 * Les faits que compte le rapport du matin, lus dans le journal `facts` de
 * hub/api (`services/facts/`) : les quatre faits de compte du fil, plus les
 * faits de facturation Stripe (`billingFacts.ts`) et store (`storeFacts.ts`).
 *
 * Lecteur tolérant : un champ ajouté par hub/api est ignoré ; seuls les champs
 * dont dépend un compteur sont exigés. Le CA Stripe ne vient pas des faits
 * mais des balance transactions (`apps/reporting/src/stripe/`).
 */
import { z } from 'zod';
import { FEED_FACT_TYPES, feedFactSchema } from '../feed/feed-fact';

export const REPORT_FACT_TYPES = [
  ...FEED_FACT_TYPES,
  'payment.succeeded',
  'subscription.trial_started',
  'billing.signal',
  'store.event',
] as const;

const envelope = { _id: z.string().min(1), occurredAt: z.date() };
const billingContext = {
  account: z.enum(['hub', 'legacy']),
  family: z.enum(['learning', 'transcription']),
};

const paymentFact = z.object({
  ...envelope,
  type: z.literal('payment.succeeded'),
  payload: z.object({
    ...billingContext,
    kind: z.enum(['new', 'renewal', 'plan_change', 'trial_conversion', 'one_shot']),
  }),
});

const trialFact = z.object({
  ...envelope,
  type: z.literal('subscription.trial_started'),
  payload: z.object(billingContext),
});

// Signal en texte libre : un signal ajouté par hub/api reste compté sous sa clé.
const signalFact = z.object({
  ...envelope,
  type: z.literal('billing.signal'),
  payload: z.object({ ...billingContext, signal: z.string().min(1).max(64) }),
});

// `kind` en texte libre : un type store ajouté par hub/api ressort en « non reconnu ».
const storeFact = z.object({
  ...envelope,
  type: z.literal('store.event'),
  payload: z.object({
    store: z.enum(['apple', 'google']),
    kind: z.string().min(1).max(64),
    sandbox: z.boolean(),
    b2b: z.boolean(),
    // Milli-unités de `currency` (hub/api `services/facts/storeFacts.ts`).
    priceMillis: z.number().nonnegative().optional(),
    currency: z.string().regex(/^[a-z]{3}$/i).optional(),
    // Aucun compte ne porte l'achat ; l'argent compte quand même.
    orphan: z.boolean().optional(),
  }),
});

export const reportFactSchema = z.discriminatedUnion('type', [
  ...feedFactSchema.options,
  paymentFact,
  trialFact,
  signalFact,
  storeFact,
]);

export type ReportFact = z.infer<typeof reportFactSchema>;
export type FactOf<T extends ReportFact['type']> = Extract<ReportFact, { type: T }>;

/** Le fait validé, ou null s'il sort du contrat. */
export function parseReportFact(document: unknown): ReportFact | null {
  const parsed = reportFactSchema.safeParse(document);
  return parsed.success ? parsed.data : null;
}
