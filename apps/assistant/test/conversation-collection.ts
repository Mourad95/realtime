import { vi } from 'vitest';

type Doc = Record<string, unknown> & { _id: string };
type Filter = Record<string, unknown>;
type Push = { $each: unknown[]; $slice: number };
type Update = {
  $push?: Record<string, Push>;
  $inc?: Record<string, number>;
  $set?: Record<string, unknown>;
  $unset?: Record<string, unknown>;
  $setOnInsert?: Record<string, unknown>;
};
type Options = { upsert?: boolean; includeResultMetadata?: boolean; arrayFilters?: Filter[] };

/** Un critère de filtre sur une valeur : égalité, `$exists`, `$in`, `$elemMatch`, `$not` (le sous-ensemble que lit `conversations.ts`). */
function test(value: unknown, want: unknown): boolean {
  if (!want || typeof want !== 'object' || want instanceof Date) return value === want;
  const op = want as { $exists?: boolean; $in?: unknown[]; $elemMatch?: Filter; $not?: unknown };
  if ('$not' in op) return !test(value, op.$not);
  if ('$exists' in op) return (value !== undefined) === op.$exists;
  if (op.$in) return op.$in.includes(value);
  return Array.isArray(value) && value.some((item) => matches(item as Doc, op.$elemMatch ?? {}));
}

const matches = (doc: Doc, filter: Filter) => Object.entries(filter).every(([key, want]) => test(doc[key], want));

/** `messages.$[m].result` : le champ posé sur chaque élément que retient le filtre de tableau `m`. */
function setFiltered(doc: Doc, path: string, value: unknown, arrayFilters: Filter[]) {
  const [array, , field] = path.split('.') as [string, string, string];
  const wanted = Object.fromEntries(arrayFilters.flatMap((filter) => Object.entries(filter)).map(([key, want]) => [key.replace(/^m\./, ''), want]));
  for (const item of (doc[array] as Doc[] | undefined) ?? []) if (matches(item, wanted)) item[field] = value;
}

function apply(doc: Doc, { $push = {}, $inc = {}, $set = {}, $unset = {} }: Update, arrayFilters: Filter[] = []) {
  for (const key of Object.keys($unset)) delete doc[key];
  for (const [key, { $each, $slice }] of Object.entries($push)) doc[key] = [...((doc[key] as unknown[] | undefined) ?? []), ...$each].slice($slice);
  for (const [key, by] of Object.entries($inc)) doc[key] = ((doc[key] as number | undefined) ?? 0) + by;
  for (const [key, value] of Object.entries($set)) {
    if (key.includes('.$[')) setFiltered(doc, key, value, arrayFilters);
    else doc[key] = value;
  }
}

/** Le curseur de `find` : tri sur un champ, saut, limite ; la projection est ignorée (les tests lisent les champs utiles). */
function cursor(found: Doc[]) {
  let rows = found;
  const self = {
    sort: (by: Record<string, 1 | -1>) => {
      const [[key, way]] = Object.entries(by) as [[string, 1 | -1]];
      rows = [...rows].sort((a, b) => ((a[key] as Date).getTime() - (b[key] as Date).getTime()) * way);
      return self;
    },
    skip: (count: number) => ((rows = rows.slice(count)), self),
    limit: (count: number) => ((rows = rows.slice(0, count)), self),
    toArray: async () => rows.map((row) => structuredClone(row)),
  };
  return self;
}

/**
 * La collection `assistant_conversations` en mémoire, avec la sémantique Mongo dont dépend `AssistantConversations` :
 * upsert qui bute sur la clé (E11000) quand le document existe hors filtre, `$push` avec `$each` et `$slice`, métadonnées
 * du résultat (`updatedExisting`), filtres de tableau.
 */
export function conversationCollection() {
  const docs = new Map<string, Doc>();
  const all = (filter: Filter) => [...docs.values()].filter((doc) => matches(doc, filter));
  return {
    docs,
    createIndex: vi.fn<(keys: unknown, options?: unknown) => Promise<string>>(async () => 'ok'),
    find: (filter: Filter) => cursor(all(filter)),
    findOne: async (filter: Filter) => structuredClone(all(filter)[0] ?? null),
    // Comme le pilote : `value` peut être nul, `updatedExisting` absent.
    findOneAndUpdate: async (filter: Filter & { _id: string }, update: Update): Promise<{ value: Doc | null; lastErrorObject: { updatedExisting?: boolean } }> => {
      const found = docs.get(filter._id);
      if (found && !matches(found, filter)) throw Object.assign(new Error('E11000 duplicate key'), { code: 11000 });
      // Comme Mongo, l'upsert recopie dans le document créé les égalités du filtre (pas les opérateurs).
      const equalities = Object.entries(filter).filter(([, want]) => !want || typeof want !== 'object' || want instanceof Date);
      const doc = found ?? { ...Object.fromEntries(equalities), _id: filter._id, ...update.$setOnInsert };
      apply(doc, update);
      docs.set(filter._id, doc);
      return { value: structuredClone(doc), lastErrorObject: { updatedExisting: Boolean(found) } };
    },
    updateOne: async (filter: Filter, update: Update) => {
      const doc = all(filter)[0];
      if (doc) apply(doc, update);
      return { matchedCount: doc ? 1 : 0 };
    },
    updateMany: async (filter: Filter, update: Update, options: Options = {}) => {
      const hit = all(filter);
      hit.forEach((doc) => apply(doc, update, options.arrayFilters));
      return { modifiedCount: hit.length };
    },
  };
}
