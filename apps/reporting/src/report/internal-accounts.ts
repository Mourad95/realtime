/**
 * Les comptes internes (équipe, test) sortent du rapport : hub/api les marque
 * `users.isInternal` (`services/identity/internalAccount.ts`). Un fait sans
 * `payload.userId` (vente sans compte, notification store orpheline) reste.
 *
 * Les ventes Stripe ne passent pas par ici : une balance transaction est de
 * l'argent reçu, quel que soit le compte (un coupon à 100 % n'en crée pas).
 */
import { type Db, type Document, ObjectId } from 'mongodb';

const OBJECT_ID = /^[a-f0-9]{24}$/i;

function userIdOf(document: Document): string | null {
  const userId: unknown = document.payload?.userId;
  return typeof userId === 'string' && OBJECT_ID.test(userId) ? userId.toLowerCase() : null;
}

/** Les ids, parmi ceux donnés, des comptes marqués internes. Une requête pour tous. */
export async function internalUserIds(factsDb: Db, userIds: readonly string[]): Promise<Set<string>> {
  if (userIds.length === 0) return new Set();
  const documents = await factsDb
    .collection('users')
    .find({ _id: { $in: userIds.map((id) => new ObjectId(id)) }, isInternal: true }, { projection: { _id: 1 } })
    .toArray();
  return new Set(documents.map((document) => String(document._id).toLowerCase()));
}

/** Les faits dont le compte n'est pas interne. */
export async function withoutInternalAccounts(factsDb: Db, documents: Document[]): Promise<Document[]> {
  const userIds = [...new Set(documents.flatMap((document) => userIdOf(document) ?? []))];
  const internal = await internalUserIds(factsDb, userIds);
  if (internal.size === 0) return documents;
  return documents.filter((document) => !internal.has(userIdOf(document) ?? ''));
}
