import { z } from 'zod';
import v2e3be3ac from './catalogs/2e3be3ac.json';
import v31778462 from './catalogs/31778462.json';
import type { JsonSchema } from './schema';

/**
 * Le catalogue de commandes de l'éditeur, relu de l'export de `hub/front`
 * (`src/containers/score-editor/model/commands/catalogExport.ts`) : une ligne,
 * un schéma et les types de parties visés par commande. Le serveur n'invente
 * rien : il filtre l'export selon les types présents, comme `buildCatalog` et
 * `buildTools` du front, que `catalog.spec.ts` compare aux goldens du front.
 *
 * Une version de l'éditeur = un fichier `catalogs/<CATALOG_VERSION>.json`.
 * Une version absente rend `409` : le front a changé de catalogue sans que le
 * serveur le connaisse.
 */

const exportSchema = z.object({
  version: z.string().regex(/^[0-9a-f]{8}$/),
  header: z.array(z.string()),
  commands: z.array(
    z.object({
      name: z.string(),
      line: z.string(),
      appliesTo: z.array(z.string()).nullable(),
      input_schema: z.record(z.string(), z.unknown()),
    }),
  ),
  drumLine: z.string(),
  instrumentTypes: z.array(z.object({ type: z.string(), family: z.string().nullable() })),
  familyLines: z.record(z.string(), z.string()),
});

export type CatalogExport = z.infer<typeof exportSchema>;

export interface Tool {
  name: string;
  description: string;
  input_schema: JsonSchema;
}

export interface Catalog {
  /** Le texte du catalogue, préfixe en cache du prompt. */
  text: string;
  tools: Tool[];
}

const asSchema = (schema: Record<string, unknown>) => schema as JsonSchema;

export const CATALOGS: ReadonlyMap<string, CatalogExport> = new Map(
  [v2e3be3ac, v31778462].map((json) => exportSchema.parse(json)).map((exported) => [exported.version, exported]),
);

/** Le haché du front (`catalog.ts`, `CATALOG_VERSION`) : FNV-1a 32 bits du catalogue canonique. */
export function fnv1a(input: string): string {
  let hash = 0x811c9dc5;
  for (const char of input) hash = Math.imul(hash ^ char.codePointAt(0)!, 0x01000193) >>> 0;
  return hash.toString(16).padStart(8, '0');
}

const applies = (appliesTo: string[] | null, kinds: ReadonlySet<string>) => appliesTo === null || appliesTo.some((kind) => kinds.has(kind));

/** Les listes fermées : batterie si présente, puis une ligne par famille, dans l'ordre des types. */
function closedLists(exported: CatalogExport, kinds: ReadonlySet<string>): string[] {
  const families = new Set(exported.instrumentTypes.flatMap(({ type, family }) => (kinds.has(type) && family !== null ? [family] : [])));
  return [...(kinds.has('drums') ? [exported.drumLine] : []), ...[...families].map((family) => exported.familyLines[family]!)];
}

export function catalogFor(exported: CatalogExport, kinds: ReadonlySet<string>): Catalog {
  const commands = exported.commands.filter((command) => applies(command.appliesTo, kinds));
  return {
    text: [...exported.header, ...commands.map((command) => command.line), ...closedLists(exported, kinds)].join('\n'),
    tools: commands.map(({ name, line, input_schema }) => ({ name, description: line, input_schema: asSchema(input_schema) })),
  };
}

/** Tous les types d'instrument : le catalogue dont la version est le haché. */
export const canonicalKinds = (exported: CatalogExport): ReadonlySet<string> => new Set(exported.instrumentTypes.map(({ type }) => type));
