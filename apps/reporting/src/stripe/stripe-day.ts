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
 *
 * Une erreur Stripe, à toute étape, fait échouer le jour : `ReportService` le
 * retente toutes les 10 min avec l'alerte `report:failed`, alors qu'un rapport
 * parti n'est plus renvoyé (`claimSend`).
 */
import { inspect } from 'node:util';
import type { Db } from 'mongodb';
import type Stripe from 'stripe';
import { z } from 'zod';
import { parisDayRange } from '../report/paris-day';
import { attributeLines, type SaleFact, type StripeDay } from './attribute';
import { balanceLineOf, type BalanceLine, type StripeAccount } from './balance-line';

export type StripeClients = Readonly<Record<StripeAccount, Stripe>>;

const toSeconds = (date: Date) => Math.floor(date.getTime() / 1000);

/** Appels Stripe simultanés au plus : un jour aux lignes orphelines nombreuses ne part pas en rafale. */
export const STRIPE_CONCURRENCY = 5;

/** `map` par lots de `STRIPE_CONCURRENCY`, dans l'ordre des entrées. */
async function mapInBatches<T, R>(items: readonly T[], map: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = [];
  for (let start = 0; start < items.length; start += STRIPE_CONCURRENCY) {
    results.push(...(await Promise.all(items.slice(start, start + STRIPE_CONCURRENCY).map(map))));
  }
  return results;
}

/** Les lignes de vente du jour d'un compte, PaymentIntent dépliée pour le rattachement. */
export async function dayBalanceLines(client: Stripe, account: StripeAccount, day: string): Promise<BalanceLine[]> {
  const { start, end } = parisDayRange(day);
  const lines: BalanceLine[] = [];
  const transactions = client.balanceTransactions.list({
    created: { gte: toSeconds(start), lt: toSeconds(end) },
    limit: 100,
    // Déplie aussi la PaymentIntent d'une source Refund : relevé en prod du 2026-11-24, 80 balance
    // transactions `refund` et `payment_refund` des deux comptes, PaymentIntent dépliée sur les 80.
    expand: ['data.source.payment_intent'],
  });
  try {
    for await (const transaction of transactions) {
      const line = balanceLineOf(account, transaction);
      if (line) lines.push(line);
    }
  } catch (error) {
    throw withStripeContext(error, `transactions du solde ${account} du ${day}`);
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

const STRIPE_ERROR_FIELDS = ['type', 'statusCode', 'requestId'] as const;

/**
 * L'erreur Stripe, avec l'objet lu, le type et le statut dans le message journalisé par
 * `ReportService` (qui ne journalise que `message`). Le nom, seul envoyé à Slack, reste celui de
 * Stripe ; `type`, `statusCode`, `requestId` et l'erreur d'origine (`cause`) restent lisibles.
 */
function withStripeContext(error: unknown, subject: string): Error {
  if (!(error instanceof Error)) return new Error(`${subject} illisible : ${inspect(error, { breakLength: Infinity, depth: 0 })}`);
  const source = error as unknown as Record<string, unknown>;
  const fields = Object.fromEntries(
    STRIPE_ERROR_FIELDS.flatMap((key) => (typeof source[key] === 'string' || typeof source[key] === 'number' ? [[key, source[key]]] : [])),
  );
  const detail = Object.values(fields).join(' ');
  const wrapped = new Error(`${subject} illisible (${detail || error.name}) : ${error.message}`, { cause: error });
  // V8 écrit l'en-tête du stack au premier accès : le nom posé ici y figure.
  wrapped.name = error.name;
  return Object.assign(wrapped, fields);
}

/** Session Checkout → sa facture, pour les sessions d'abonnement. */
async function invoicesOfSessions(client: Stripe, sessions: readonly string[]): Promise<Map<string, string>> {
  const pairs = await mapInBatches(sessions, async (id) => {
    const { invoice } = await client.checkout.sessions
      .retrieve(id)
      .catch((error: unknown) => Promise.reject(withStripeContext(error, `session Checkout ${id}`)));
    return [id, typeof invoice === 'string' ? invoice : invoice?.id] as const;
  });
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

/** La session Checkout d'une PaymentIntent : son identifiant, puis sa facture s'il y en a une. */
async function sessionReferences(client: Stripe, paymentIntent: string): Promise<string[]> {
  const { data } = await client.checkout.sessions
    .list({ payment_intent: paymentIntent, limit: 1 })
    .catch((error: unknown) => Promise.reject(withStripeContext(error, `session Checkout de ${paymentIntent}`)));
  const session = data[0];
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
  const candidates = new Map(await mapInBatches(intents, async (id) => [id, await sessionReferences(client, id)] as const));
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
