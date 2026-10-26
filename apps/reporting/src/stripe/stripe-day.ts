/**
 * Les ventes Stripe d'un jour de Paris, lues sur les deux comptes (HUB et
 * legacy) puis rattachées aux faits `payment.succeeded` du journal. Lecture
 * seule, chez Stripe comme dans Mongo.
 *
 * Une PaymentIntent d'abonnement porte la facture (`in_…`) ou la session
 * Checkout (`cs_…`) dans `order_reference`, le fait porte la facture : une
 * session sans fait se résout par sa facture (relevé du 18/10 : 6 ventes HUB
 * sur 6 rattachées ainsi). Un achat ponctuel n'a pas de facture : son fait
 * porte la session.
 */
import type { Db } from 'mongodb';
import type Stripe from 'stripe';
import { z } from 'zod';
import { parisDayRange } from '../report/paris-day';
import { eurOnly, inEur, type ToEur } from '../stores/store-money';
import { attributeLines, type SaleFact, type StripeDay } from './attribute';
import { balanceLineOf, type BalanceLine, type StripeAccount } from './balance-line';

export type StripeClients = Readonly<Record<StripeAccount, Stripe>>;

const toSeconds = (date: Date) => Math.floor(date.getTime() / 1000);

/** Les lignes de vente du jour d'un compte, PaymentIntent dépliée pour le rattachement. */
export async function dayBalanceLines(client: Stripe, account: StripeAccount, day: string): Promise<BalanceLine[]> {
  const { start, end } = parisDayRange(day);
  const lines: BalanceLine[] = [];
  const transactions = client.balanceTransactions.list({
    created: { gte: toSeconds(start), lt: toSeconds(end) },
    limit: 100,
    expand: ['data.source.payment_intent'],
  });
  for await (const transaction of transactions) {
    const line = balanceLineOf(account, transaction);
    if (line) lines.push(line);
  }
  return lines;
}

const saleFactSchema = z.object({
  payload: z.object({
    orderReference: z.string().min(1),
    family: z.enum(['learning', 'transcription']),
    kind: z.string().min(1),
  }),
});

/** Les faits `payment.succeeded` HUB de ces références ; un fait hors contrat est écarté. */
export async function saleFactsByReference(factsDb: Db, references: readonly string[]): Promise<Map<string, SaleFact>> {
  const facts = new Map<string, SaleFact>();
  if (references.length === 0) return facts;
  const documents = await factsDb
    .collection('facts')
    .find(
      { type: 'payment.succeeded', 'payload.account': 'hub', 'payload.orderReference': { $in: [...references] } },
      { projection: { 'payload.orderReference': 1, 'payload.family': 1, 'payload.kind': 1 } },
    )
    .toArray();
  for (const document of documents) {
    const parsed = saleFactSchema.safeParse(document);
    if (parsed.success) {
      const { orderReference, family, kind } = parsed.data.payload;
      facts.set(orderReference, { family, kind });
    }
  }
  return facts;
}

/** Session Checkout → sa facture, pour les sessions d'abonnement. */
async function invoicesOfSessions(client: Stripe, sessions: readonly string[]): Promise<Map<string, string>> {
  const pairs = await Promise.all(
    sessions.map(async (id) => {
      const { invoice } = await client.checkout.sessions.retrieve(id);
      return [id, typeof invoice === 'string' ? invoice : invoice?.id] as const;
    }),
  );
  return new Map(pairs.filter((pair): pair is readonly [string, string] => Boolean(pair[1])));
}

/** Le fait de chaque référence HUB, directement ou par la facture de sa session. */
export async function hubSaleFacts(client: Stripe, factsDb: Db, references: readonly string[]): Promise<Map<string, SaleFact>> {
  const facts = await saleFactsByReference(factsDb, references);
  const sessions = references.filter((reference) => reference.startsWith('cs_') && !facts.has(reference));
  const invoiceOf = await invoicesOfSessions(client, sessions);
  const viaInvoice = await saleFactsByReference(factsDb, [...invoiceOf.values()]);
  for (const [session, invoice] of invoiceOf) {
    const fact = viaInvoice.get(invoice);
    if (fact) facts.set(session, fact);
  }
  return facts;
}

/** Une vente hors euro (PayPal, devise du client) passe au taux BCE du jour du rapport. */
export async function stripeDay(clients: StripeClients, factsDb: Db, day: string, toEur: ToEur = eurOnly): Promise<StripeDay> {
  const [hub, legacy] = await Promise.all([
    dayBalanceLines(clients.hub, 'hub', day),
    dayBalanceLines(clients.legacy, 'legacy', day),
  ]);
  const references = [...new Set(hub.flatMap((line) => (line.orderReference ? [line.orderReference] : [])))];
  const facts = await hubSaleFacts(clients.hub, factsDb, references);
  return attributeLines([...hub, ...legacy], facts, (amount, currency) => inEur(amount, currency, day, toEur));
}
