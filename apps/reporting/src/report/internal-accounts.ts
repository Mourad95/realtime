/**
 * Les comptes internes (équipe, test) sortent du rapport : hub/api les marque
 * `users.isInternal` (`services/identity/internalAccount.ts`). Un fait sans
 * `payload.userId` (vente sans compte, notification store orpheline) reste.
 *
 * `payload.userId` est l'id HUB, ou, pour un fait de facturation du Stripe
 * legacy (`account: 'legacy'`), l'id lu dans la metadata de l'abonnement, qui
 * peut être l'id api-legacy : il se cherche aussi dans `users.legacyId`.
 *
 * Les ventes Stripe ne passent pas par ici : une balance transaction est de
 * l'argent reçu, quel que soit le compte (un coupon à 100 % n'en crée pas). Le
 * montant d'un `store.event` d'un compte interne, lui, sort avec le fait.
 */
import { type Db, type Document, ObjectId } from 'mongodb';

const OBJECT_ID = /^[a-f0-9]{24}$/i;
/** Ids par requête : une journée en compte quelques centaines, la borne tient le pire cas. */
const CHUNK = 1000;

function userIdOf(document: Document): string | null {
  const userId: unknown = document.payload?.userId;
  return typeof userId === 'string' && OBJECT_ID.test(userId) ? userId.toLowerCase() : null;
}

async function internalAmong(factsDb: Db, ids: readonly string[]): Promise<string[]> {
  const filter = {
    isInternal: true,
    // `$gt: ''` rend l'index partiel `legacyId_unique_nonempty` utilisable.
    $or: [{ _id: { $in: ids.map((id) => new ObjectId(id)) } }, { legacyId: { $in: [...ids], $gt: '' } }],
  };
  const documents = await factsDb.collection('users').find(filter, { projection: { _id: 1, legacyId: 1 } }).toArray();
  return documents.flatMap((document) => [String(document._id), ...(typeof document.legacyId === 'string' ? [document.legacyId] : [])]);
}

/** Les ids, parmi ceux donnés (HUB ou api-legacy), des comptes marqués internes. */
export async function internalUserIds(factsDb: Db, userIds: readonly string[]): Promise<Set<string>> {
  const chunks: string[][] = [];
  for (let i = 0; i < userIds.length; i += CHUNK) chunks.push(userIds.slice(i, i + CHUNK));
  const found = await Promise.all(chunks.map((chunk) => internalAmong(factsDb, chunk)));
  return new Set(found.flat().map((id) => id.toLowerCase()));
}

export async function withoutInternalAccounts(factsDb: Db, documents: Document[]): Promise<Document[]> {
  const owners = documents.map(userIdOf);
  const internal = await internalUserIds(factsDb, [...new Set(owners.filter((id): id is string => id !== null))]);
  if (internal.size === 0) return documents;
  return documents.filter((_, i) => !internal.has(owners[i] ?? ''));
}
