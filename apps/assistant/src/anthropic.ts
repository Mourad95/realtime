import { createHash } from 'node:crypto';
import { MAX_TOOL_CUTS, type Tool } from './catalog/catalog';

/**
 * L'appel du modèle en HTTP direct, sans SDK (ADR-0045, décision 6), repris
 * de l'adaptateur mesuré au banc (`hub/front`
 * `src/containers/score-editor/model/commands/bench/adapters.ts`) : consignes
 * et catalogue en préfixe mis en cache, un outil par commande, appel forcé,
 * raisonnement coupé (Haiku 5.5 accepte les deux) ; sous `reasoning`, réflexion
 * et outil libre (variante R du banc). Pas de mode strict : 20
 * outils stricts au plus (HTTP 400, relevé le 2026-11-05) pour 32 commandes ;
 * le juge valide chaque entrée. Les coupures de cache des outils (`toolsOf`)
 * sont propres au serveur : l'adaptateur du banc n'en pose pas, le banc ne
 * mesure donc pas la relecture d'une tête entre combinaisons de parties.
 */

export const MESSAGES_URL = 'https://api.anthropic.com/v1/messages';
export const API_VERSION = '2026-10-21';
/** Une portée pèse 65 jetons par mesure (relevé du 2026-11-07, 2 357 à 2 767 jetons pour 40 mesures) : 8 192 écrivent 126 mesures. Au-delà, la sortie est hors contrat. */
export const MAX_TOKENS = 8192;
/**
 * Sans réflexion : le défaut de Haiku 5.5, écrit pour qu'un changement de défaut côté API ne change pas le service en
 * silence (skill claude-api, `shared/model-migration.md`, « Choosing an effort level »). En changer repasse par le
 * banc ; `high` au plus tant que `thinking` est coupé, sinon 400.
 */
export const EFFORT = 'medium';
/**
 * L'Édition réfléchie et sa relance sans appel (`ModelRequest.effort`), comme la variante L des bancs un pas, roll et
 * multi-tours des 2026-11-16 et 2026-11-17 : sans recul contre `medium`, latence et coût en baisse (wiki assistant,
 * « Édition réfléchie à `effort: low` »). Les catalogues figés et la relance `PLAIN_INSTRUCTIONS`, non mesurés à `low`,
 * gardent `EFFORT`.
 */
export const REASONING_EFFORT = 'low';
/**
 * Délai de l'appel au modèle, nouveaux essais compris. Avec l'identité
 * (`IDENTITY_TIMEOUT_MS`), un tour finit en 33 s au plus, et une relance d'écriture (`WRITE_DEADLINE_MS`) en 55 s, sous les 60 s du navigateur
 * (`hub/front` `chopyClient.ts`, spec §5.3) : le client lit l'erreur du
 * serveur au lieu d'abandonner sans savoir si la demande a compté.
 */
/** 8 192 jetons au débit relevé de 335 jetons/s (2026-11-07) prennent 24,5 s. */
export const DEADLINE_MS = 30_000;
/**
 * Délai d'une relance d'écriture de la partition (`WRITE_ONLY`) : une grande plage ou des mesures très denses
 * dépassaient 30 s (prod, 2026-11-17 : 123 mesures, puis 13 mesures denses). Avec l'identité, 55 s au plus : les 5 s
 * qui restent sous les 60 s du navigateur (`hub/front` `chopyClient.ts`, `CHOPY_TIMEOUT_MS`) couvrent les écritures
 * Mongo du tour (place, journal, dépense), que ce délai ne borne pas.
 */
export const WRITE_DEADLINE_MS = 52_000;
/**
 * Deux nouveaux essais, attente doublée à chaque fois, `retry-after` respecté :
 * la conduite des SDK officiels (skill claude-api, `error-codes.md`, 429 et
 * 500/529). Un essai qui n'aurait pas `MIN_ATTEMPT_MS` avant l'échéance n'est pas tenté.
 */
export const RETRIES = 2;
const RETRY_BASE_MS = 500;
/** Le temps laissé à un nouvel essai : la porte de latence p95 du banc (spec assistant Chopy §8.4, 3 s). */
export const MIN_ATTEMPT_MS = 3000;
const RETRYABLE: ReadonlySet<number> = new Set([429, 500, 502, 503, 529]);
/** L'échéance coupe l'appel : un nouvel essai n'aurait plus le temps d'aboutir. */
const FINAL_NETWORK_ERRORS: ReadonlySet<string> = new Set(['TimeoutError', 'AbortError']);
const REQUEST_ID = /^[A-Za-z0-9_-]{1,64}$/;

export interface Usage {
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
}

export interface Completion {
  /** `id` : celui du bloc `tool_use`, que cite le `tool_result` d'un tour de suite. */
  calls: { name: string; input: unknown; id?: string }[];
  usage: Usage;
  /** Présent si le modèle a refusé (`stop_reason: "refusal"`) : la catégorie de `stop_details`, `null` si absente. */
  refusal?: string | null;
  /** Le contenu du tour tel que rendu, à renvoyer tel quel en message `assistant` d'un tour de suite. */
  content?: readonly unknown[];
  /** Servi par la clé de secours (`fallback.ts`) : le journal en tire `fallbackCostUsd`, à rapprocher de l'autre organisation Console. */
  fallbackKey?: true;
  /** La réponse écrite d'un tour en mode texte (`ModelRequest.text`) : ses blocs `text` mis bout à bout, sans le résumé du raisonnement. */
  text?: string;
}

/**
 * Le mode texte d'un profil sans outils (Analyse, aiguilleur ; spec 2026-11-10-chopy-analyse-musicale §4.5) : la sortie
 * suit `schema` (`output_config.format`), le raisonnement et la longueur sont ceux du profil. Le profil Modifier ne le
 * pose pas : son corps reste celui du banc.
 */
export interface TextMode {
  thinking: { type: 'adaptive'; display: 'summarized' } | { type: 'disabled' };
  effort: 'low' | 'medium' | 'high';
  maxTokens: number;
  schema: Readonly<Record<string, unknown>>;
  /** Un point de cache sur les consignes : seulement pour des consignes constantes d'un appel à l'autre (le guide). */
  cacheInstructions?: boolean;
}

/** Un résultat d'outil en erreur (doc « Handle tool calls ») : le modèle corrige son appel au tour suivant. */
export interface ToolError {
  type: 'tool_result';
  tool_use_id: string;
  is_error: true;
  content: string;
}

export interface ModelRequest {
  instructions: string;
  catalog: string;
  tools: readonly Tool[];
  /** Les têtes d'outils à mettre aussi en cache (`Catalog.cacheCuts`) : une longueur `n` coupe après `tools[n - 1]`. */
  toolCuts?: readonly number[];
  turn: string;
  /** Le seul outil permis à ce tour. Changer `tool_choice` garde le cache des consignes et du catalogue. */
  forcedTool?: string;
  /** Le tour précédent du modèle et ses appels rendus en erreur : la demande continue au lieu de repartir. */
  followUp?: { content: readonly unknown[]; results: readonly ToolError[] };
  /** Le temps laissé à l'appel, nouveaux essais compris ; `DEADLINE_MS` par défaut (`budgetOf`). */
  budgetMs?: number;
  /**
   * L'Édition réfléchie (spec 2026-11-15-chopy-edition-reflechie §2.3) : réflexion adaptative, outil non forcé, car
   * Haiku 5.5 saute la réflexion sous un outil forcé (skill claude-api, `model-migration.md`) ; `forcedTool` est
   * alors ignoré, comme au banc (variante R). Un tour de suite (`followUp`) reste forcé en `any`, réflexion comprise :
   * ses blocs `thinking` reviennent tels quels.
   */
  reasoning?: true;
  /** L'effort de l'appel, `EFFORT` par défaut ; la relance d'un tour réfléchi le garde (`REASONING_EFFORT`). */
  effort?: TextMode['effort'];
  /**
   * Le mode texte : ni outils ni `tool_choice` ; `catalog` porte alors les données mises en cache (partition et faits),
   * en premier bloc du message de l'utilisateur comme au banc (`bancs/banc.mjs`), et `turn` le suit.
   */
  text?: TextMode;
}

/** Le délai d'une demande : le sien, sinon `DEADLINE_MS`. */
export const budgetOf = ({ budgetMs }: Pick<ModelRequest, 'budgetMs'>): number => budgetMs ?? DEADLINE_MS;

/** Ce qui reste du délai d'une demande partie à `started`, sur la même horloge que `now`. */
export const remainingMs = (request: Pick<ModelRequest, 'budgetMs'>, started: number, now: number): number => budgetOf(request) - (now - started);

/**
 * L'échec du fournisseur : statut HTTP, ou nom de l'erreur réseau. Jamais la clé ni le corps ; seulement le
 * `request_id` de l'erreur, la référence que le support d'Anthropic sait retrouver.
 */
export class ProviderError extends Error {
  constructor(
    readonly detail: string,
    readonly requestId?: string,
    /** Refus de facturation de l'organisation (crédits épuisés, paiement, limite) : seule une autre clé (`fallback.ts`) peut répondre. */
    readonly outOfCredits = false,
  ) {
    super(`fournisseur : ${detail}`);
  }
}

/**
 * Message documenté des crédits épuisés : « Your credit balance is too low to access the Anthropic API »
 * (docs Claude, « Errors »). Le code HTTP de ce cas n'y est pas donné ; `402 billing_error` est la classe
 * des erreurs de facturation de la même page. Le message n'est jamais recopié dans l'erreur levée.
 */
const CREDITS_EXHAUSTED = /credit balance is too low/i;

function isOutOfCredits(status: number, json: unknown): boolean {
  if (status === 402) return true;
  const error = typeof json === 'object' && json !== null && 'error' in json ? json.error : undefined;
  const message = typeof error === 'object' && error !== null && 'message' in error ? error.message : undefined;
  return typeof message === 'string' && CREDITS_EXHAUSTED.test(message);
}

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

interface Reply {
  stop_reason?: string;
  stop_details?: { category?: string | null } | null;
  content: { type: string; id?: string; name?: string; input?: unknown; text?: string }[];
  usage: { input_tokens: number; output_tokens: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number };
}

const system = (request: ModelRequest) => [
  { type: 'text', text: request.instructions },
  { type: 'text', text: request.catalog, cache_control: { type: 'ephemeral' } },
];

/**
 * Les outils envoyés : les mêmes, un point de cache en fin de chaque tête partagée. Au plus `MAX_TOOL_CUTS`, les
 * plus profondes : avec celui du catalogue, les quatre points permis, au-delà desquels l'API rend 400.
 */
const toolsOf = ({ tools, toolCuts = [] }: ModelRequest) => {
  const cuts = new Set(toolCuts.filter((cut) => cut > 0 && cut < tools.length).slice(-MAX_TOOL_CUTS));
  return tools.map((tool, index) => (cuts.has(index + 1) ? { ...tool, cache_control: { type: 'ephemeral' } } : tool));
};

function body(model: string, request: ModelRequest) {
  if (request.text) return textBody(model, request, request.text);
  return { ...countBody(model, request), max_tokens: MAX_TOKENS, output_config: { effort: request.effort ?? EFFORT } };
}

/** Un bloc de texte vide est refusé par l'API : sans données (l'aiguilleur), le message ne porte que le tour. */
function textBody(model: string, request: ModelRequest, mode: TextMode) {
  const cached = request.catalog ? [{ type: 'text', text: request.catalog, cache_control: { type: 'ephemeral' } }] : [];
  return {
    model,
    max_tokens: mode.maxTokens,
    thinking: mode.thinking,
    output_config: { effort: mode.effort, format: { type: 'json_schema', schema: mode.schema } },
    system: [{ type: 'text', text: request.instructions, ...(mode.cacheInstructions ? { cache_control: { type: 'ephemeral' } } : {}) }],
    messages: [{ role: 'user', content: [...cached, { type: 'text', text: request.turn }] }],
  };
}

/** L'outil imposé : sous réflexion, libre au premier tour et `any` au tour de suite ; sinon l'outil forcé, ou `any`. */
function choiceOf({ reasoning, followUp, forcedTool }: ModelRequest) {
  if (reasoning) return { type: followUp ? 'any' : 'auto' };
  return forcedTool ? { type: 'tool', name: forcedTool } : { type: 'any' };
}

/** Le corps de `count_tokens` : celui de l'appel sans `max_tokens`, pour compter exactement ce qui part. */
export function countBody(model: string, request: ModelRequest) {
  if (request.text) {
    const { max_tokens: _, ...counted } = textBody(model, request, request.text);
    return counted;
  }
  return {
    model,
    system: system(request),
    tools: toolsOf(request),
    tool_choice: choiceOf(request),
    thinking: { type: request.reasoning ? 'adaptive' : 'disabled' },
    messages: [
      { role: 'user', content: request.turn },
      ...(request.followUp
        ? [
            { role: 'assistant', content: request.followUp.content },
            { role: 'user', content: request.followUp.results },
          ]
        : []),
    ],
  };
}

/**
 * L'empreinte du préfixe mis en cache, outils puis système (l'ordre de rendu de l'API) : deux tours de même
 * empreinte peuvent partager tout le préfixe. Deux empreintes différentes peuvent encore partager une tête
 * d'outils (`Catalog.cacheCuts`) : un `cacheRead` partiel sous une empreinte froide est cette relecture.
 */
export const prefixOf = (request: ModelRequest): string =>
  createHash('sha256')
    .update(JSON.stringify({ tools: request.tools, system: system(request) }))
    .digest('hex')
    .slice(0, 12);

const usageOf = (usage: Reply['usage']): Usage => ({ input: usage.input_tokens, cacheRead: usage.cache_read_input_tokens ?? 0, cacheWrite: usage.cache_creation_input_tokens ?? 0, output: usage.output_tokens });

/**
 * Une sortie coupée par `max_tokens` porte des appels tronqués : aucun n'est rendu, le juge la tient pour invalide.
 * Un refus se lit avant le contenu (skill claude-api, `model-migration.md`, Haiku 5.5) : vide ou partiel, il ne
 * rend aucun appel. Seul un tour arrêté sur `tool_use` garde son contenu : la boucle d'outils ne continue
 * que « while `stop_reason` is `"tool_use"` » (doc « How tool use works »), donc lui seul se reprend en tour de suite.
 */
const parse = ({ stop_reason, stop_details, content, usage }: Reply, textMode: boolean): Completion => {
  if (textMode) return parseText({ stop_reason, stop_details, content, usage });
  const calls = content.filter((block) => block.type === 'tool_use').map((block) => ({ name: block.name ?? '', input: block.input, ...(block.id ? { id: block.id } : {}) }));
  const counted = usageOf(usage);
  if (stop_reason === 'refusal') return { calls: [], usage: counted, refusal: stop_details?.category ?? null };
  if (stop_reason === 'max_tokens') return { calls: [], usage: counted };
  return { calls, usage: counted, ...(stop_reason === 'tool_use' ? { content } : {}) };
};

/** Le mode texte : les blocs `text` seuls, jamais ceux du raisonnement ; un refus ou une sortie coupée ne rend aucun texte. */
function parseText({ stop_reason, stop_details, content, usage }: Reply): Completion {
  const counted = usageOf(usage);
  if (stop_reason === 'refusal') return { calls: [], usage: counted, refusal: stop_details?.category ?? null };
  if (stop_reason === 'max_tokens') return { calls: [], usage: counted };
  const text = content.flatMap((block) => (block.type === 'text' && typeof block.text === 'string' ? [block.text] : [])).join('');
  return { calls: [], usage: counted, text };
}

/** Un corps non lu garde la connexion occupée : on le libère avant de passer à la suite. */
const release = (response: Response) => response.body?.cancel().catch(() => undefined);

/** Le corps d'erreur est lu pour son seul `request_id`, borné à sa forme connue. */
async function failure(response: Response): Promise<ProviderError> {
  const json: unknown = await response.json().catch(() => null);
  const requestId = typeof json === 'object' && json !== null && 'request_id' in json ? json.request_id : undefined;
  return new ProviderError(
    `HTTP ${response.status}`,
    typeof requestId === 'string' && REQUEST_ID.test(requestId) ? requestId : undefined,
    isOutOfCredits(response.status, json),
  );
}

/** `retry-after` en secondes ; l'absent ou l'illisible ne compte pas. */
function retryAfterMs(response: Response): number {
  const seconds = Number(response.headers.get('retry-after'));
  return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : 0;
}

export interface ModelClient {
  complete(request: ModelRequest): Promise<Completion>;
}

export interface ClientOptions {
  key: string;
  model: string;
  fetch?: FetchLike;
  sleep?: (ms: number) => Promise<void>;
  clock?: () => number;
}

type Attempt = { response: Response } | { error: ProviderError; retryable: boolean };

export function anthropicClient(options: ClientOptions): ModelClient {
  const { key, model, fetch: fetchImpl = fetch, sleep = (ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)), clock = () => performance.now() } = options;
  const post = async (payload: string, signal: AbortSignal): Promise<Attempt> => {
    try {
      return { response: await fetchImpl(MESSAGES_URL, { method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': key, 'anthropic-version': API_VERSION }, body: payload, signal }) };
    } catch (error) {
      const name = error instanceof Error ? error.name : 'Error';
      return { error: new ProviderError(name), retryable: !FINAL_NETWORK_ERRORS.has(name) };
    }
  };
  const retryable = (attempt: Attempt) => ('response' in attempt ? RETRYABLE.has(attempt.response.status) : attempt.retryable);
  /** L'attente avant le nouvel essai `retry` (1 pour le premier), ou `null` si l'essai n'aurait plus `MIN_ATTEMPT_MS` avant l'échéance. */
  const delay = (retry: number, last: Attempt, deadline: number): number | null => {
    const wait = Math.max(RETRY_BASE_MS * 2 ** (retry - 1), 'response' in last ? retryAfterMs(last.response) : 0);
    return clock() + wait + MIN_ATTEMPT_MS <= deadline ? wait : null;
  };
  return {
    async complete(request) {
      // `budgetMs` se calcule sur performance.now(), fractionnaire ; AbortSignal.timeout refuse tout non-entier (ERR_OUT_OF_RANGE).
      const budget = Math.floor(budgetOf(request));
      const deadline = clock() + budget;
      const signal = AbortSignal.timeout(budget);
      const payload = JSON.stringify(body(model, request));
      let last = await post(payload, signal);
      for (let retry = 1; retry <= RETRIES && retryable(last); retry++) {
        const wait = delay(retry, last, deadline);
        if (wait === null) break;
        if ('response' in last) await release(last.response);
        await sleep(wait);
        last = await post(payload, signal);
      }
      if ('error' in last) throw last.error;
      if (!last.response.ok) throw await failure(last.response);
      try {
        return parse((await last.response.json()) as Reply, request.text !== undefined);
      } catch {
        throw new ProviderError('réponse illisible');
      }
    },
  };
}

/**
 * Prix Haiku 5.5 en dollars par million de jetons, écriture de cache à 5 minutes ; `long` vaut pour une requête dont
 * le prompt passe `LONG_PROMPT_TOKENS`. Page « Pricing » de la doc Claude, relevée le 2026-11-13 : « A request's
 * prompt length counts all of its input tokens, including cache reads and cache writes. Each request is priced on its
 * own ».
 */
export const PRICES: Readonly<Record<string, { base: Usage; long?: Usage }>> = {
  'claude-haiku-5-5': {
    base: { input: 0.1, cacheRead: 0.01, cacheWrite: 0.125, output: 0.5 },
    long: { input: 0.5, cacheRead: 0.05, cacheWrite: 0.625, output: 2.5 },
  },
};

export const LONG_PROMPT_TOKENS = 100_000;

const promptOf = (usage: Usage) => usage.input + usage.cacheRead + usage.cacheWrite;

const priced = (usage: Usage, price: Usage) =>
  (usage.input * price.input + usage.cacheRead * price.cacheRead + usage.cacheWrite * price.cacheWrite + usage.output * price.output) / 1_000_000;

/** L'usage de deux appels d'un même tour, additionné pour le journal. */
export const addedUsage = (a: Usage, b: Usage): Usage => ({ input: a.input + b.input, cacheRead: a.cacheRead + b.cacheRead, cacheWrite: a.cacheWrite + b.cacheWrite, output: a.output + b.output });

/** Le coût de requêtes au fournisseur, chacune au palier de son propre prompt : jamais celui de leur somme. */
export function costUsd(model: string, ...requests: readonly Usage[]): number {
  const price = PRICES[model];
  if (!price) throw new Error(`prix inconnu pour ${model}`);
  return requests.reduce((sum, usage) => sum + priced(usage, price.long && promptOf(usage) > LONG_PROMPT_TOKENS ? price.long : price.base), 0);
}
