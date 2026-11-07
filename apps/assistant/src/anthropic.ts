import type { Tool } from './catalog/catalog';

/**
 * L'appel du modèle en HTTP direct, sans SDK (ADR-0045, décision 6), repris
 * de l'adaptateur mesuré au banc (`hub/front`
 * `src/containers/score-editor/model/commands/bench/adapters.ts`) : consignes
 * et catalogue en préfixe mis en cache, un outil par commande, appel forcé,
 * raisonnement coupé (Haiku 5.5 accepte les deux). Pas de mode strict : 20
 * outils stricts au plus (HTTP 400, relevé le 2026-11-05) pour 32 commandes ;
 * le juge valide chaque entrée.
 */

export const MESSAGES_URL = 'https://api.anthropic.com/v1/messages';
export const API_VERSION = '2026-10-21';
/** Une portée pèse 65 jetons par mesure (relevé du 2026-11-07, 2 357 à 2 767 jetons pour 40 mesures) : 8 192 écrivent 126 mesures. Au-delà, la sortie est hors contrat. */
export const MAX_TOKENS = 8192;
/**
 * Délai de l'appel au modèle, nouvel essai compris. Avec l'identité
 * (`IDENTITY_TIMEOUT_MS`), le tour finit avant le délai de 36 s du navigateur
 * (`hub/front` `chopyClient.ts`, spec §5.3) : le client lit l'erreur du
 * serveur au lieu d'abandonner sans savoir si la demande a compté.
 */
/** 8 192 jetons au débit relevé de 335 jetons/s (2026-11-07) prennent 24,5 s. */
export const DEADLINE_MS = 30_000;
const RETRY_DELAY_MS = 500;
const RETRYABLE: ReadonlySet<number> = new Set([429, 500, 502, 503, 529]);

export interface Usage {
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
}

export interface Completion {
  calls: { name: string; input: unknown }[];
  usage: Usage;
}

export interface ModelRequest {
  instructions: string;
  catalog: string;
  tools: readonly Tool[];
  turn: string;
  /** Le seul outil permis à ce tour. Changer `tool_choice` garde le cache des consignes et du catalogue. */
  forcedTool?: string;
}

/** L'échec du fournisseur : statut HTTP, ou nom de l'erreur réseau. Jamais la clé ni le corps. */
export class ProviderError extends Error {
  constructor(readonly detail: string) {
    super(`fournisseur : ${detail}`);
  }
}

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

interface Reply {
  stop_reason?: string;
  content: { type: string; name?: string; input?: unknown }[];
  usage: { input_tokens: number; output_tokens: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number };
}

function body(model: string, request: ModelRequest) {
  return {
    model,
    max_tokens: MAX_TOKENS,
    system: [
      { type: 'text', text: request.instructions },
      { type: 'text', text: request.catalog, cache_control: { type: 'ephemeral' } },
    ],
    tools: request.tools,
    tool_choice: request.forcedTool ? { type: 'tool', name: request.forcedTool } : { type: 'any' },
    thinking: { type: 'disabled' },
    messages: [{ role: 'user', content: request.turn }],
  };
}

/** Une sortie coupée par `max_tokens` porte des appels tronqués : aucun n'est rendu, le juge la tient pour invalide. */
const parse = ({ stop_reason, content, usage }: Reply): Completion => ({
  calls: stop_reason === 'max_tokens' ? [] : content.filter((block) => block.type === 'tool_use').map((block) => ({ name: block.name ?? '', input: block.input })),
  usage: { input: usage.input_tokens, cacheRead: usage.cache_read_input_tokens ?? 0, cacheWrite: usage.cache_creation_input_tokens ?? 0, output: usage.output_tokens },
});

/** Un corps non lu garde la connexion occupée : on le libère avant de passer à la suite. */
const release = (response: Response) => response.body?.cancel().catch(() => undefined);

export interface ModelClient {
  complete(request: ModelRequest): Promise<Completion>;
}

export function anthropicClient(options: { key: string; model: string; fetch?: FetchLike; sleep?: (ms: number) => Promise<void> }): ModelClient {
  const { key, model, fetch: fetchImpl = fetch, sleep = (ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)) } = options;
  const post = async (payload: string, signal: AbortSignal): Promise<Response> => {
    try {
      return await fetchImpl(MESSAGES_URL, { method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': key, 'anthropic-version': API_VERSION }, body: payload, signal });
    } catch (error) {
      throw new ProviderError(error instanceof Error ? error.name : 'Error');
    }
  };
  return {
    async complete(request) {
      const signal = AbortSignal.timeout(DEADLINE_MS);
      const payload = JSON.stringify(body(model, request));
      let response = await post(payload, signal);
      if (RETRYABLE.has(response.status)) {
        await release(response);
        await sleep(RETRY_DELAY_MS);
        response = await post(payload, signal);
      }
      if (!response.ok) {
        await release(response);
        throw new ProviderError(`HTTP ${response.status}`);
      }
      try {
        return parse((await response.json()) as Reply);
      } catch {
        throw new ProviderError('réponse illisible');
      }
    },
  };
}

/** Prix Haiku 5.5 en dollars par million de jetons (skill claude-api, relevé pour le banc, `cost.ts`). */
export const PRICES: Readonly<Record<string, Usage>> = {
  'claude-haiku-5-5': { input: 0.1, cacheRead: 0.01, cacheWrite: 0.125, output: 0.5 },
};

export function costUsd(model: string, usage: Usage): number {
  const price = PRICES[model];
  if (!price) throw new Error(`prix inconnu pour ${model}`);
  return (usage.input * price.input + usage.cacheRead * price.cacheRead + usage.cacheWrite * price.cacheWrite + usage.output * price.output) / 1_000_000;
}
