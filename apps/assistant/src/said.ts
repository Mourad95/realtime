import type { Completion } from './anthropic';
import type { Tool } from './catalog/catalog';
import type { JsonSchema } from './catalog/schema';

/**
 * La phrase de l'Édition réfléchie (spec 2026-11-15-chopy-edition-reflechie §2.2) : un champ `message` exigé dans
 * `params` de `clarify` et `refuse`, montré au modèle seulement. Il sort de l'appel avant le juge, qui valide contre le
 * catalogue tel quel. Miroir de front `bench/prompt.ts` (`SAID`, `withSaid`) et `bench/adapters.ts` (`unsaid`).
 *
 * Dans `params`, à côté de `reason` ou `missing` : posé au premier niveau, Haiku y remontait aussi `reason` (banc du
 * 2026-11-15). La langue se dit dans la description du champ : dite dans les consignes seules, la phrase sortait en
 * français sur une demande anglaise (même banc).
 */
export const SAID = 'message';
const SAID_ON: ReadonlySet<string> = new Set(['clarify', 'refuse']);
const SAID_SCHEMA: JsonSchema = {
  type: 'string',
  description: 'One sentence for the user, written in the language of the text in <request> (English request: English sentence), not French unless the request is French. Plain musical words, as a musician says them: never a command, tool or code name, never an underscore.',
};

/**
 * La phrase d'une modification (spec §2.2 bis, décision de Joris du 2026-11-15 : « une phrase rédigée par Chopy après
 * chaque modif réussie ») : un outil à part, appelé une fois après les commandes. Un champ de plus dans chaque commande
 * gonflerait tout le catalogue ; `tell` sort de la réponse avant le juge, comme `message`.
 */
export const TELL = 'tell';
export const TELL_TOOL: Tool = {
  name: TELL,
  description:
    'Only after every edit command the request needs, in the same reply (a part of a named kind: add_part then change_part_type; more music: add_measures with read_notes), call tell once, last: one sentence for the user that says what you did, as done, naming the passage (bars, part, hand) in plain musical words. Never with clarify or refuse: their message says it.',
  input_schema: { type: 'object', properties: { [SAID]: SAID_SCHEMA }, required: [SAID] },
};

export function withSaid(tool: Tool): Tool {
  const params = tool.input_schema.properties?.params;
  if (!SAID_ON.has(tool.name) || !params) return tool;
  const said: JsonSchema = { ...params, properties: { ...params.properties, [SAID]: SAID_SCHEMA }, required: [...(params.required ?? []), SAID] };
  return { ...tool, input_schema: { ...tool.input_schema, properties: { ...tool.input_schema.properties, params: said } } };
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

type Call = Completion['calls'][number];

/** L'appel sans sa phrase, et la phrase telle qu'écrite (le contrôle la juge ensuite, `say.ts`). */
function unsaidCall(call: Call): { call: Call; said?: unknown } {
  const { input } = call;
  if (!SAID_ON.has(call.name) || !isRecord(input) || !isRecord(input.params) || !(SAID in input.params)) return { call };
  const { [SAID]: said, ...params } = input.params;
  return { call: { ...call, input: { ...input, params } }, said };
}

/** La phrase de `tell`, à son premier niveau ou, glissée comme ailleurs, dans `params`. */
function toldOf(call: Call | undefined): unknown {
  if (!call || !isRecord(call.input)) return undefined;
  const { input } = call;
  return SAID in input ? input[SAID] : isRecord(input.params) ? input.params[SAID] : undefined;
}

/**
 * Les appels sans phrase ni `tell`, et la phrase : celle du premier `clarify` ou `refuse` qui en porte une, sinon celle
 * du premier `tell` ; absente sinon. Un `clarify` ou un `refuse` sans phrase ne prend jamais celle de `tell`, qui dit
 * une modification faite : le texte tout fait du front la remplace (revue de la PR 2762).
 */
export function unsaid(completion: Completion): { completion: Completion; said?: unknown } {
  const parts = completion.calls.filter(({ name }) => name !== TELL).map(unsaidCall);
  const asked = parts.some(({ call }) => SAID_ON.has(call.name));
  const said = parts.find((part) => part.said !== undefined)?.said ?? (asked ? undefined : toldOf(completion.calls.find(({ name }) => name === TELL)));
  return { completion: { ...completion, calls: parts.map(({ call }) => call) }, ...(said !== undefined ? { said } : {}) };
}

/**
 * La phrase du seul `tell` : celle du tour de la phrase des tranches (`TOLD`, `service.ts`). Ses commandes sont déjà
 * appliquées : la phrase d'un `refuse` ou d'un `clarify` y dirait un refus après une composition réussie (revue de la
 * PR 3006, fil 20909).
 */
export const tellSaid = (completion: Completion): unknown => toldOf(completion.calls.find(({ name }) => name === TELL));
