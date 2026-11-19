/**
 * Les ventes Stripe d'un jour de Paris, lues sur les deux comptes (HUB et
 * legacy) puis rattachées aux faits `payment.succeeded` du journal. Lecture
 * seule, chez Stripe comme dans Mongo.
 *
 * Une PaymentIntent d'abonnement porte la facture (`in_…`) ou la session
 * Checkout (`cs_…`) dans `order_reference`, le fait porte la facture : une
 * session sans fait se résout par sa facture (relevé du 18/10 : 6 ventes HUB
 * sur 6 rattachées ainsi). Un achat ponctuel n'a pas de facture : son fait
 * porte la session. Une ligne restée sans fait repasse par la session
 * Checkout de sa PaymentIntent (`withSessionFallback`).
 */
import { Logger } from '@nestjs/common';
import type { Db } from 'mongodb';
import type Stripe from 'stripe';
import { z } from 'zod';
import { parisDayRange } from '../report/paris-day';
import { attributeLines, type SaleFact, type StripeDay } from './attribute';
import { balanceLineOf, type BalanceLine, type StripeAccount } from './balance-line';

export type StripeClients = Readonly<Record<StripeAccount, Stripe>>;

const log = new Logger('stripe-day');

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
  // Comme le repli par PaymentIntent : une session illisible laisse sa ligne au repli, puis non
  // rattachée, au lieu de faire tomber tout le rapport du jour.
  const pairs = await Promise.all(
    sessions.map((id) =>
      client.checkout.sessions.retrieve(id).then(
        ({ invoice }) => [id, typeof invoice === 'string' ? invoice : invoice?.id] as const,
        (error: unknown) => {
          log.warn(`facture de la session ${id} illisible (${stripeErrorOf(error)})`);
          return [id, undefined] as const;
        },
      ),
    ),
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

/** « StripeRateLimitError 429 : message » : le type et le statut distinguent une panne d'une absence. */
function stripeErrorOf(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const { type, statusCode } = error as { type?: string; statusCode?: number };
  const tags = [type, statusCode].filter(Boolean).join(' ');
  return tags ? `${tags} : ${error.message}` : error.message;
}

/** La session Checkout d'une PaymentIntent : son identifiant, puis sa facture s'il y en a une. */
async function sessionReferences(client: Stripe, paymentIntent: string): Promise<string[]> {
  // Le repli est un complément : son échec laisse la ligne non rattachée, sans tomber le rapport,
  // et se journalise pour qu'une panne Stripe ne se lise pas comme un fait manquant.
  const session = await client.checkout.sessions.list({ payment_intent: paymentIntent, limit: 1 }).then(
    ({ data }) => data[0],
    (error: unknown) => {
      log.warn(`repli : session Checkout de ${paymentIntent} illisible (${stripeErrorOf(error)})`);
      return undefined;
    },
  );
  if (!session) return [];
  const invoice = typeof session.invoice === 'string' ? session.invoice : session.invoice?.id;
  return invoice ? [session.id, invoice] : [session.id];
}

/**
 * Repli pour une ligne HUB dont la référence n'a pas de fait, ou qui n'en a pas : la session
 * Checkout de sa PaymentIntent, puis la facture de cette session. Relevé du 19/11 sur 31 jours :
 * 6 ventes HUB sans fait pour leur référence, rattachées ainsi chacune à un fait du même jour et
 * du même montant. La ligne prend la référence qui porte le fait.
 */
async function withSessionFallback(
  client: Stripe,
  factsDb: Db,
  lines: readonly BalanceLine[],
  facts: ReadonlyMap<string, SaleFact>,
): Promise<{ lines: BalanceLine[]; facts: Map<string, SaleFact> }> {
  const orphan = (line: BalanceLine) => !line.giftCard && !(line.orderReference && facts.has(line.orderReference));
  const intents = [...new Set(lines.filter(orphan).flatMap((line) => (line.paymentIntent ? [line.paymentIntent] : [])))];
  if (intents.length === 0) return { lines: [...lines], facts: new Map(facts) };
  const candidates = new Map(await Promise.all(intents.map(async (id) => [id, await sessionReferences(client, id)] as const)));
  const found = await saleFactsByReference(factsDb, [...new Set([...candidates.values()].flat())]);
  const reattached = lines.map((line) => {
    const reference = orphan(line) && line.paymentIntent ? candidates.get(line.paymentIntent)?.find((id) => found.has(id)) : undefined;
    return reference ? { ...line, orderReference: reference } : line;
  });
  return { lines: reattached, facts: new Map([...facts, ...found]) };
}

export async function stripeDay(clients: StripeClients, factsDb: Db, day: string): Promise<StripeDay> {
  const [hub, legacy] = await Promise.all([
    dayBalanceLines(clients.hub, 'hub', day),
    dayBalanceLines(clients.legacy, 'legacy', day),
  ]);
  const references = [...new Set(hub.flatMap((line) => (line.orderReference ? [line.orderReference] : [])))];
  const direct = await hubSaleFacts(clients.hub, factsDb, references);
  const { lines, facts } = await withSessionFallback(clients.hub, factsDb, hub, direct);
  return attributeLines([...lines, ...legacy], facts);
}
