import type { Completion, ToolError } from './anthropic';
import type { Tool } from './catalog/catalog';
import { validate, type JsonSchema } from './catalog/schema';
import { MAX_COMMANDS, type AssistantCommand, type ClarifyCode, type RefuseReason, type ScoreEditReply } from './contract';
import { TELL } from './said';

/**
 * Ce que la route rend de la sortie du modèle (spec Chopy §5.3) : des commandes
 * dont chaque entrée respecte le schéma de son outil, ou un code (aucun texte du
 * modèle à l'écran, §5.1). `clarify` rend ce qu'il faut préciser, par son code :
 * l'écran pose sa propre question. L'ancien catalogue (`2e3be3ac`) portait une
 * question libre : le journal la garde, le front reçoit le code général.
 */

export interface Judged {
  reply: ScoreEditReply;
  /** Pour le journal. */
  result: 'commands' | 'refuse' | 'clarify' | 'invalid' | 'refusal';
  /** La question libre de `clarify` sur l'ancien catalogue, journalisée seulement. */
  question?: string;
  /** La catégorie d'un refus du modèle, journalisée seulement. */
  refusal?: string | null;
}

const META = new Set(['clarify', 'refuse']);
const INVALID: Judged = { reply: { refuse: 'not_understood' }, result: 'invalid' };

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * Le modèle rend parfois params ou target en texte JSON, avec une accolade de trop, sans la dernière (`write_notes`
 * d'une variation) ou suivi de balises parasites (`{"scope": "track", "track": 1}</invoke>`, banc du roll du
 * 2026-11-09) : seule la forme se répare, le schéma juge le reste.
 */
function parsedJson(text: string): unknown {
  for (const candidate of [text, text.replace(/\}$/, ''), `${text}}`, text.slice(0, text.lastIndexOf('}') + 1)]) {
    try {
      return JSON.parse(candidate);
    } catch {
      continue;
    }
  }
  return text;
}

/**
 * Les paramètres posés au premier niveau, sans leur enveloppe : vu au banc réel du roll (2026-11-09, Haiku 5.5,
 * catalogue 27867157), `clarify {missing}` 9 fois sur 222 demandes, rendu « pas compris ». Seule la forme change.
 */
function wrapped(input: Record<string, unknown>): Record<string, unknown> {
  const { target, params, ...rest } = input;
  if (params !== undefined || Object.keys(rest).length === 0) return input;
  return { ...(target === undefined ? {} : { target }), params: rest };
}

const propertiesOf = (schema: JsonSchema | undefined, key: string) => schema?.properties?.[key]?.properties;

/**
 * Une clé que params ne déclare pas mais que la cible présente déclare (`delete {target: bars, params: {track: 3}}`,
 * même banc) rejoint la cible, sans écraser la sienne. Sans cible, rien ne bouge : la portée ne se devine pas.
 */
function narrowed(input: Record<string, unknown>, schema: JsonSchema | undefined): Record<string, unknown> {
  const targetKeys = propertiesOf(schema, 'target');
  const paramKeys = propertiesOf(schema, 'params') ?? {};
  const { target, params } = input;
  if (!targetKeys || !isRecord(target) || !isRecord(params)) return input;
  const moves = (key: string) => !Object.hasOwn(paramKeys, key) && Object.hasOwn(targetKeys, key) && !Object.hasOwn(target, key);
  const entries = Object.entries(params);
  if (!entries.some(([key]) => moves(key))) return input;
  return {
    ...input,
    target: { ...target, ...Object.fromEntries(entries.filter(([key]) => moves(key))) },
    params: Object.fromEntries(entries.filter(([key]) => !moves(key))),
  };
}

/** Les bornes qui disent la portée du roll : des mesures nommées sont `bars`, une piste seule est `track`. */
const SCOPE_OF: readonly [string, string][] = [['fromBar', 'bars'], ['toBar', 'bars'], ['track', 'track']];

/**
 * Une cible du roll sans `scope` mais bornée (`velocity_ramp {target: {fromBar: 5, toBar: 8, track: 1}}`, banc du
 * 2026-11-09) : la borne dit la portée, que le roll résout de même (`rollTarget.ts`, hors `selection` seule la
 * borne filtre). Sans borne de mesure ni de piste, rien ne se déduit : sélection et tout restent à dire.
 */
function scopeOf(target: Record<string, unknown>, schema: JsonSchema | undefined): string | undefined {
  const scopes = schema?.properties?.target?.properties?.scope?.enum;
  if (target.scope !== undefined || !Array.isArray(scopes)) return undefined;
  return SCOPE_OF.find(([key, value]) => target[key] !== undefined && scopes.includes(value))?.[1];
}

function scoped(input: Record<string, unknown>, schema: JsonSchema | undefined): Record<string, unknown> {
  const { target } = input;
  const scope = isRecord(target) ? scopeOf(target, schema) : undefined;
  return scope ? { ...input, target: { scope, ...(target as Record<string, unknown>) } } : input;
}

/**
 * Le nom anglais d'une figure pour sa graphie du schéma : banc multi-tours R du 2026-11-15 (Haiku 5.5, catalogue
 * 73dd9d34), `insert_drum {figure: "eighth"}` 56 fois sur 13 conversations × 3, sur les relances, malgré la
 * consigne. Un même mot, une même valeur : seule la graphie change, et seulement vers une valeur que le schéma de
 * l'outil liste ; tout autre texte reste tel quel et le schéma le refuse.
 */
const FIGURE_NAMES: Readonly<Record<string, string>> = { eighth: '8th', sixteenth: '16th', 'thirty-second': '32nd', thirtysecond: '32nd' };

function spelled(params: Record<string, unknown>, schema: JsonSchema | undefined): Record<string, unknown> {
  const figure = typeof params.figure === 'string' ? FIGURE_NAMES[params.figure.toLowerCase()] : undefined;
  const listed = propertiesOf(schema, 'params')?.figure?.enum;
  return figure && Array.isArray(listed) && listed.includes(figure) ? { ...params, figure } : params;
}

/** Un objet seulement : un texte qui se lit en nombre ou en booléen reste texte, et le schéma le refuse. */
function textual(raw: Record<string, unknown>, key: string): Record<string, unknown> {
  const value = typeof raw[key] === 'string' ? parsedJson(raw[key]) : undefined;
  return isRecord(value) ? { [key]: value } : {};
}

/**
 * La forme, pas le sens : la cible rangée dans `params` revient à sa place, et un
 * `params` vide s'efface (l'outil sans paramètre ne le déclare pas). Le schéma
 * juge ensuite ; rien n'est deviné.
 */
function reshaped(raw: unknown, schema: JsonSchema | undefined): unknown {
  const parsed = isRecord(raw) ? { ...raw, ...textual(raw, 'params'), ...textual(raw, 'target') } : raw;
  if (!isRecord(parsed)) return parsed;
  const input = wrapped(parsed);
  if (!isRecord(input.params)) return input;
  const { target, ...params } = input.params;
  const lifted = scoped(narrowed(isRecord(target) && input.target === undefined ? { ...input, target, params } : input, schema), schema);
  if (Object.keys(lifted.params as object).length > 0) return { ...lifted, params: spelled(lifted.params as Record<string, unknown>, schema) };
  const { params: _empty, ...rest } = lifted;
  return rest;
}

function meta(name: string, params: Record<string, unknown>): Judged {
  if (name === 'clarify') {
    if ('missing' in params) return { reply: { clarify: params.missing as ClarifyCode }, result: 'clarify' };
    return { reply: { clarify: 'ambiguous' }, result: 'clarify', question: String(params.question) };
  }
  return { reply: { refuse: params.reason as RefuseReason }, result: 'refuse' };
}

/**
 * Une réponse qui joint `refuse` ou `clarify` à d'autres appels est invalide (`judge`). Plutôt que de rendre « pas
 * compris », la route la renvoie une fois au modèle, chaque appel en erreur avec la raison (doc « Handle tool calls » :
 * `tool_result` avec `is_error`, message instructif). Au banc du 2026-11-08 (Haiku 5.5, catalogue 8b3343ec, 4 demandes
 * mixtes × 3), le premier tour mêlait 8 fois sur 12, le second rendait le refus seul 8 fois sur 8. Un message qui
 * disait seulement « Call refuse alone » laissait l'édition seule 3 fois sur 9 : d'où « Do not call it again » et la
 * raison (aucune édition n'est appliquée). Deux méta-commandes ne se rejouent pas : laquelle garder n'a pas de
 * réponse sûre. `null` : rien à rejouer. `tell`, la phrase d'une modification (`said.ts`), ne compte pas : la phrase
 * d'un `clarify` ou d'un `refuse` l'emporte sur elle, sans rejeu.
 */
export function aloneErrors(completion: Completion): ToolError[] | null {
  const metas = completion.calls.filter(({ name }) => META.has(name));
  const acting = completion.calls.filter(({ name }) => name !== TELL);
  if (metas.length !== 1 || acting.length < 2 || !completion.content || completion.calls.some(({ id }) => !id)) return null;
  const kept = metas[0]!.name;
  return completion.calls.map(({ name, id }) => ({
    type: 'tool_result',
    tool_use_id: id!,
    is_error: true,
    content:
      name === kept
        ? `Not applied: you called ${kept}, so part of this request cannot be done as asked. ${kept} must be the only call of the reply. Reply with ${kept} alone, same params, and no other call.`
        : `Not applied: you also called ${kept}, so part of this request cannot be done as asked; the editor then applies none of its edits, this one included. Do not call it again. Reply with ${kept} alone.`,
  }));
}

export function judge(completion: Completion, tools: readonly Tool[]): Judged {
  // Le modèle a décliné la demande : l'écran le dit, comme pour une demande hors de l'éditeur.
  if (completion.refusal !== undefined) return { reply: { refuse: 'out_of_scope' }, result: 'refusal', refusal: completion.refusal };
  const schemas = new Map(tools.map((tool) => [tool.name, tool.input_schema]));
  const calls = completion.calls.map(({ name, input }) => ({ name, input: reshaped(input, schemas.get(name)) }));
  if (calls.length === 0 || calls.length > MAX_COMMANDS) return INVALID;
  const valid = calls.every(({ name, input }) => {
    const schema = schemas.get(name);
    return schema !== undefined && isRecord(input) && validate(schema, input, 'input') === null;
  });
  const metas = calls.filter(({ name }) => META.has(name));
  if (!valid || (metas.length > 0 && calls.length > 1)) return INVALID;
  if (metas.length === 1) return meta(calls[0]!.name, (calls[0]!.input as { params: Record<string, unknown> }).params);
  const commands = calls.map(({ name, input }): AssistantCommand => {
    const { target, params = {} } = input as Omit<AssistantCommand, 'command'>;
    return { command: name, ...(target ? { target } : {}), params };
  });
  return { reply: { commands }, result: 'commands' };
}
