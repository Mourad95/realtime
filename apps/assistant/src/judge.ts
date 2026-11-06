import type { Completion } from './anthropic';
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
  result: 'commands' | 'refuse' | 'clarify' | 'invalid';
  /** La question libre de `clarify` sur l'ancien catalogue, journalisée seulement. */
  question?: string;
}

const META = new Set(['clarify', 'refuse']);
const INVALID: Judged = { reply: { refuse: 'not_understood' }, result: 'invalid' };

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

function meta(name: string, params: Record<string, unknown>): Judged {
  if (name === 'clarify') {
    if ('missing' in params) return { reply: { clarify: params.missing as ClarifyCode }, result: 'clarify' };
    return { reply: { clarify: 'ambiguous' }, result: 'clarify', question: String(params.question) };
  }
  return { reply: { refuse: params.reason as RefuseReason }, result: 'refuse' };
}

export function judge({ calls }: Completion, tools: readonly Tool[]): Judged {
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
    const { target, params } = input as Omit<AssistantCommand, 'command'>;
    return { command: name, ...(target ? { target } : {}), ...(params ? { params } : {}) };
  });
  return { reply: { commands }, result: 'commands' };
}
