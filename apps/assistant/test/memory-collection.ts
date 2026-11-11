import { vi } from 'vitest';

type Doc = Record<string, unknown> & { _id: string };
type Update = { $inc?: Record<string, number>; $max?: Record<string, number>; $setOnInsert?: Record<string, unknown>; $set?: Record<string, unknown>; $addToSet?: Record<string, unknown> };

const test = (value: unknown, want: unknown) => {
  if (!want || typeof want !== 'object' || want instanceof Date) return value === want;
  const op = want as { $in?: unknown[]; $lt?: number; $gt?: number | Date; $lte?: Date; $ne?: unknown };
  if (op.$in) return op.$in.includes(value);
  if (op.$lte) return value instanceof Date && value <= op.$lte;
  // Sur un tableau, `$ne` exige qu'aucun élément ne vaille la valeur (sémantique Mongo).
  if ('$ne' in op) return Array.isArray(value) ? !value.includes(op.$ne) : value !== op.$ne;
  if (op.$gt instanceof Date) return value instanceof Date && value > op.$gt;
  if (op.$lt !== undefined) return typeof value === 'number' && value < op.$lt;
  return typeof value === 'number' && value > (op.$gt as number);
};

/**
 * Une collection en mémoire : le sous-ensemble d'opérations du store, avec la sémantique Mongo de `$inc`, des
 * filtres et de l'upsert (un document présent mais hors filtre fait échouer l'insertion : clé en double, E11000).
 */
export function memoryCollection() {
  const docs = new Map<string, Doc>();
  const matches = (doc: Doc, filter: Record<string, unknown>) => Object.entries(filter).every(([key, want]) => test(doc[key], want));
  const apply = (doc: Doc, { $inc = {}, $max = {}, $set = {}, $addToSet = {} }: Update) => {
    for (const [key, item] of Object.entries($addToSet)) doc[key] = [...new Set([...((doc[key] as unknown[] | undefined) ?? []), item])];
    for (const [key, by] of Object.entries($inc)) doc[key] = ((doc[key] as number | undefined) ?? 0) + by;
    for (const [key, floor] of Object.entries($max)) doc[key] = Math.max((doc[key] as number | undefined) ?? floor, floor);
    Object.assign(doc, $set);
  };
  return {
    docs,
    createIndex: vi.fn<() => Promise<string>>(async () => 'ok'),
    insertOne: vi.fn<(doc: unknown) => Promise<{ acknowledged: boolean; doc: unknown }>>(async (doc) => ({ acknowledged: true, doc })),
    findOne: async ({ _id }: { _id: string }) => docs.get(_id) ?? null,
    findOneAndUpdate: async (filter: Record<string, unknown> & { _id: string }, update: Update, options: { upsert?: boolean } = {}) => {
      const found = docs.get(filter._id);
      if (found && !matches(found, filter)) {
        if (options.upsert) throw Object.assign(new Error('E11000 duplicate key'), { code: 11000 });
        return null;
      }
      if (!found && !options.upsert) return null;
      const doc = found ?? { _id: filter._id, ...update.$setOnInsert };
      apply(doc, update);
      docs.set(filter._id, doc);
      return { ...doc };
    },
    updateOne: async (filter: Record<string, unknown>, update: Update, options: { upsert?: boolean } = {}) => {
      let doc = [...docs.values()].find((candidate) => matches(candidate, filter));
      const matchedCount = doc ? 1 : 0;
      const upserted = !doc && options.upsert === true;
      if (upserted) docs.set(filter._id as string, (doc = { _id: filter._id as string, ...update.$setOnInsert }));
      // MongoDB applique aussi les autres opérateurs au document inséré.
      if (doc) apply(doc, update);
      return { matchedCount, modifiedCount: matchedCount, upsertedCount: upserted ? 1 : 0 };
    },
    updateMany: async (filter: Record<string, unknown>, update: Update) => {
      const hit = [...docs.values()].filter((candidate) => matches(candidate, filter));
      hit.forEach((doc) => apply(doc, update));
      return { modifiedCount: hit.length };
    },
  };
}
