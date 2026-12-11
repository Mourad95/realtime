import { z } from 'zod';
import v2e3be3ac from './catalogs/2e3be3ac.json';
import v31778462 from './catalogs/31778462.json';
import v089ae4a7 from './catalogs/089ae4a7.json';
import ve9654071 from './catalogs/e9654071.json';
import v85c8d3b3 from './catalogs/85c8d3b3.json';
import v0199ed58 from './catalogs/0199ed58.json';
import v8b3343ec from './catalogs/8b3343ec.json';
import v27867157 from './catalogs/27867157.json';
import v31ef51d7 from './catalogs/31ef51d7.json';
import vee46c82a from './catalogs/ee46c82a.json';
import v73dd9d34 from './catalogs/73dd9d34.json';
import vb0d9c181 from './catalogs/b0d9c181.json';
import v5ae9b9e3 from './catalogs/5ae9b9e3.json';
import v9eb808af from './catalogs/9eb808af.json';
import v00b4b084 from './catalogs/00b4b084.json';
import v8eadd9f8 from './catalogs/8eadd9f8.json';
import v2f67ff4e from './catalogs/2f67ff4e.json';
import v47f05f2f from './catalogs/47f05f2f.json';
import v92483329 from './catalogs/92483329.json';
import { NAMED_PITCH } from '../edit-rules';
import type { JsonSchema } from './schema';

/**
 * Le catalogue de commandes de l'éditeur, relu de l'export de `hub/front`
 * (`src/containers/score-editor/model/commands/catalogExport.ts`) : une ligne,
 * un schéma et les types de parties visés par commande. Le serveur n'invente
 * rien : il filtre l'export selon les types présents, comme `buildCatalog` et
 * `buildTools` du front, que `catalog.spec.ts` compare aux goldens du front.
 *
 * Une version de l'éditeur = un fichier `catalogs/<CATALOG_VERSION>.json`. Le piano roll exporte le sien
 * (`src/containers/score/roll-assistant/rollCatalogExport.ts`, `surface: "roll"`), relu par le même algorithme :
 * `drums` y est le seul type, et `appliesTo` vaut `["drums"]` pour `set_drum_piece`.
 * Une version absente rend `409` : le front a changé de catalogue sans que le
 * serveur le connaisse.
 */

const exportSchema = z.object({
  /** L'éditeur du catalogue : la partition, ou le piano roll (spec 2026-11-09-chopy-piano-roll §7). Absent : la partition. */
  surface: z.enum(['score', 'roll']).optional(),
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
export type Surface = NonNullable<CatalogExport['surface']>;

export const surfaceOf = (exported: CatalogExport): Surface => exported.surface ?? 'score';

export interface Tool {
  name: string;
  description: string;
  input_schema: JsonSchema;
}

export interface Catalog {
  /** Le texte canonique du catalogue, dont la version est le haché. */
  text: string;
  /**
   * Le catalogue envoyé au modèle, préfixe en cache. Pour une version de `VARIANT_D`, sans les lignes de commande,
   * déjà dans la description de chaque outil ; pour les autres, le texte canonique, celui de leur banc.
   */
  prompt: string;
  tools: Tool[];
  /**
   * Les longueurs de tête d'outils mises en cache en plus du préfixe entier : une tête que partagent d'autres
   * combinaisons de parties se relit au lieu de se réécrire quand l'une d'elles l'a écrite (voir `cacheCuts`).
   */
  cacheCuts: number[];
}

/**
 * Les versions mesurées au banc avec la variante D (2026-11-07, 406 phrases × 3 : même justesse que le texte
 * canonique, 12 % moins chère par réussite). Une version plus ancienne garde le catalogue de son banc.
 */
export const VARIANT_D: ReadonlySet<string> = new Set(['8b3343ec', '31ef51d7', '73dd9d34', 'b0d9c181', '5ae9b9e3', '9eb808af', '00b4b084', '8eadd9f8', '2f67ff4e', '47f05f2f', '92483329']);

const asSchema = (schema: Record<string, unknown>) => schema as JsonSchema;

interface ToolInput {
  properties: { params?: { properties?: object }; target?: { properties?: object } } & Record<string, unknown>;
  required?: string[];
}

/**
 * Le schéma montré au modèle. Un `params` sans propriété (delete, to_rest…) le
 * poussait à y ranger la cible (6 suppressions sur 7 refusées, mesuré le
 * 2026-11-06) : l'outil ne le montre pas, et le juge rend `params: {}` au front.
 * La version du catalogue, hachée sur le texte, ne change pas.
 */
function modelSchema(schema: Record<string, unknown>): JsonSchema {
  const { properties, required = [] } = schema as unknown as ToolInput;
  const declared = properties.params?.properties;
  if (!declared || Object.keys(declared).length > 0) return asSchema(schema);
  const { params: _hidden, ...shown } = properties;
  return asSchema({ ...schema, properties: shown, required: required.filter((name) => name !== 'params') });
}

export const CATALOGS: ReadonlyMap<string, CatalogExport> = new Map(
  [v2e3be3ac, v31778462, v089ae4a7, ve9654071, v85c8d3b3, v0199ed58, v8b3343ec, v27867157, v31ef51d7, vee46c82a, v73dd9d34, vb0d9c181, v5ae9b9e3, v9eb808af, v00b4b084, v8eadd9f8, v2f67ff4e, v47f05f2f, v92483329].map((json) => exportSchema.parse(json)).map((exported) => [exported.version, exported]),
);

/**
 * La cible des notes prend `pitch` (92483329 et après) : la règle des hauteurs nommées du tour le nomme (`editRulesFor`,
 * edit-rules.ts). Un catalogue plus ancien refuserait ce champ (`additionalProperties: false`).
 */
export function targetsPitch(exported: CatalogExport): boolean {
  const schema = exported.commands.find(({ name }) => name === 'transpose')?.input_schema as ToolInput | undefined;
  return Object.hasOwn(schema?.properties.target?.properties ?? {}, 'pitch');
}

/** Le catalogue du tour prend les règles du jour (`editRulesFor`, `current`) s'il donne `pitch` à la cible, sinon celles de sa livraison. */
export const takesCurrentRules = targetsPitch;

function withoutPitch(tool: Tool): Tool {
  const { properties } = tool.input_schema as unknown as ToolInput;
  const target = properties.target as { properties?: Record<string, unknown> } | undefined;
  if (!target?.properties || !Object.hasOwn(target.properties, 'pitch')) return tool;
  const { pitch: _hidden, ...shown } = target.properties;
  return { ...tool, input_schema: asSchema({ ...tool.input_schema, properties: { ...properties, target: { ...target, properties: shown } } }) };
}

/**
 * Les outils montrés au modèle pour cette demande : `pitch` de la cible (92483329) seulement si elle nomme une hauteur
 * (`NAMED_PITCH`). Montré à tous les tours, il en écartait d'autres demandes (banc des défauts de décembre du front,
 * 2026-12-02 : violon 6/6 sans lui, 1/6 avec). Sans hauteur nommée, les outils sont ceux de 47f05f2f ; la version, le
 * juge et l'exécuteur du front gardent `pitch`. Copie de `shownToolsFor` (front, `bench/prompt.ts`).
 */
export const toolsForRequest = (tools: Tool[], request: string): Tool[] => (NAMED_PITCH.test(request) ? tools : tools.map(withoutPitch));

/**
 * Les versions hachées sur le texte seul. Depuis 92483329, le front hache aussi le schéma de chaque commande
 * (`versionSource` de `catalog.ts`) : ce catalogue ne change que des schémas (`pitch` de la cible), et son texte est
 * celui de 47f05f2f, que la prod sert figé.
 */
const TEXT_HASHED: ReadonlySet<string> = new Set(['2e3be3ac', '31778462', '089ae4a7', 'e9654071', '85c8d3b3', '0199ed58', '8b3343ec', '27867157', '31ef51d7', 'ee46c82a', '73dd9d34', 'b0d9c181', '5ae9b9e3', '9eb808af', '00b4b084', '8eadd9f8', '2f67ff4e', '47f05f2f']);

/** Ce que hache la version d'un catalogue livré : son texte canonique, puis ses schémas pour une version d'après 47f05f2f. */
export function versionSource(exported: CatalogExport): string {
  const { text } = catalogFor(exported, canonicalKinds(exported));
  return TEXT_HASHED.has(exported.version) ? text : [text, JSON.stringify(exported.commands.map(({ input_schema }) => input_schema))].join('\n');
}

/** Le haché du front (`catalog.ts`, `CATALOG_VERSION`) : FNV-1a 32 bits de `versionSource`. */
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

/** Au plus trois coupures d'outils : avec celle du catalogue, les quatre points de cache permis (skill claude-api, `prompt-caching.md`). */
export const MAX_TOOL_CUTS = 3;

const CANONICAL_CUTS = new WeakMap<CatalogExport, number[]>();

/**
 * Les coupures de la tête d'outils, en indices du catalogue entier. Une coupure tombe là où l'intersection des
 * types visés par les commandes déjà passées rétrécit (après les commandes universelles, après celles de toutes
 * les parties à hauteur…) : la tête qui précède est la même, au jeton près, pour toute combinaison à laquelle
 * chacune de ses commandes s'applique. L'intersection part de tous les types : une commande qui les énumère tous
 * vaut une universelle et ne coupe rien. Elles ne dépendent que de l'export, calculées une fois par version.
 */
function canonicalCuts(exported: CatalogExport): number[] {
  const known = CANONICAL_CUTS.get(exported);
  if (known) return known;
  const cuts: number[] = [];
  let shared: ReadonlySet<string> = canonicalKinds(exported);
  for (const [index, { appliesTo }] of exported.commands.entries()) {
    const next = appliesTo === null ? shared : new Set(appliesTo.filter((kind) => shared.has(kind)));
    if (index > 0 && next.size < shared.size) cuts.push(index);
    shared = next;
  }
  CANONICAL_CUTS.set(exported, cuts);
  return cuts;
}

/**
 * Les coupures qui valent pour `kinds` : celles qui tombent avant la première commande écartée. Au-delà de
 * `MAX_TOOL_CUTS`, les plus profondes restent (rendues dans l'ordre croissant), celles qui épargnent le plus de
 * jetons à chaque relecture. Le modèle reçoit les mêmes outils : un point de cache ne change aucun jeton.
 */
function cacheCuts(exported: CatalogExport, kinds: ReadonlySet<string>): number[] {
  const head = exported.commands.findIndex(({ appliesTo }) => !applies(appliesTo, kinds));
  return canonicalCuts(exported)
    .filter((cut) => head === -1 || cut <= head)
    .slice(-MAX_TOOL_CUTS);
}

export function catalogFor(exported: CatalogExport, kinds: ReadonlySet<string>): Catalog {
  const commands = exported.commands.filter((command) => applies(command.appliesTo, kinds));
  const lists = closedLists(exported, kinds);
  const text = [...exported.header, ...commands.map((command) => command.line), ...lists].join('\n');
  return {
    text,
    prompt: VARIANT_D.has(exported.version) ? [...exported.header, ...lists].join('\n') : text,
    tools: commands.map(({ name, line, input_schema }) => ({ name, description: line, input_schema: modelSchema(input_schema) })),
    cacheCuts: cacheCuts(exported, kinds),
  };
}

/** Tous les types d'instrument : le catalogue dont la version est le haché. */
export const canonicalKinds = (exported: CatalogExport): ReadonlySet<string> => new Set(exported.instrumentTypes.map(({ type }) => type));
