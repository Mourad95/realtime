import type { Collection, Document } from 'mongodb';

/** « An existing index has the same name as the requested index but different options » : la durée d'un TTL a changé. */
const INDEX_OPTIONS_CONFLICT = 85;
const INDEX_NOT_FOUND = 27;

const hasCode = (error: unknown, code: number) => typeof error === 'object' && error !== null && 'code' in error && error.code === code;

const sameKey = (a: Document, b: Record<string, 1>) => JSON.stringify(a) === JSON.stringify(b);

/**
 * Pose un index TTL, et le met à la durée voulue s'il existe déjà avec une autre. `createIndex` ne modifie jamais un
 * index existant : il refuse (IndexOptionsConflict, code 85), et le service ne démarrerait plus. L'index est alors
 * retiré puis reposé, ce que les droits `readWrite` permettent (`collMod` demanderait `dbAdmin`). Deux instances qui
 * démarrent ensemble peuvent retirer le même index : celle qui ne le trouve plus (IndexNotFound, code 27) le repose.
 */
export async function ensureTtlIndex<T extends Document>(collection: Collection<T>, key: Record<string, 1>, expireAfterSeconds: number): Promise<void> {
  try {
    await collection.createIndex(key, { expireAfterSeconds });
    return;
  } catch (error) {
    if (!hasCode(error, INDEX_OPTIONS_CONFLICT)) throw error;
  }
  const existing = (await collection.indexes()).find((index) => sameKey(index.key, key));
  if (existing?.name) {
    try {
      await collection.dropIndex(existing.name);
    } catch (error) {
      if (!hasCode(error, INDEX_NOT_FOUND)) throw error;
    }
  }
  await collection.createIndex(key, { expireAfterSeconds });
}
