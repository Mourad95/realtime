import type { Completion, ToolError } from './anthropic';
import type { Tool } from './catalog/catalog';
import { validate } from './catalog/schema';
import { MAX_COMMANDS, type AssistantCommand, type ClarifyCode, type RefuseReason, type ScoreEditReply } from './contract';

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

/** Le modèle rend parfois params en texte JSON, parfois avec une accolade de trop : seule la forme se répare, le schéma juge le reste. */
function parsedParams(text: string): unknown {
  for (const candidate of [text, text.replace(/\}$/, '')]) {
    try {
      return JSON.parse(candidate);
    } catch {
      continue;
    }
  }
  return text;
}

/**
 * La forme, pas le sens : la cible rangée dans `params` revient à sa place, et un
 * `params` vide s'efface (l'outil sans paramètre ne le déclare pas). Le schéma
 * juge ensuite ; rien n'est deviné.
 */
function reshaped(raw: unknown): unknown {
  const input = isRecord(raw) && typeof raw.params === 'string' ? { ...raw, params: parsedParams(raw.params) } : raw;
  if (!isRecord(input) || !isRecord(input.params)) return input;
  const { target, ...params } = input.params;
  const lifted = isRecord(target) && input.target === undefined ? { ...input, target, params } : input;
  if (Object.keys(lifted.params as object).length > 0) return lifted;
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
 * réponse sûre. `null` : rien à rejouer.
 */
export function aloneErrors(completion: Completion): ToolError[] | null {
  const metas = completion.calls.filter(({ name }) => META.has(name));
  if (metas.length !== 1 || completion.calls.length < 2 || !completion.content || completion.calls.some(({ id }) => !id)) return null;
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
  const calls = completion.calls.map(({ name, input }) => ({ name, input: reshaped(input) }));
  if (calls.length === 0 || calls.length > MAX_COMMANDS) return INVALID;
  const schemas = new Map(tools.map((tool) => [tool.name, tool.input_schema]));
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
