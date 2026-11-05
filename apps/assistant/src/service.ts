import { z } from 'zod';
import { costUsd, ProviderError, type Completion, type ModelClient } from './anthropic';
import { CATALOGS, catalogFor, type CatalogExport } from './catalog/catalog';
import { contextSchema, renderAssistantContext } from './context/context';
import { ERROR_CODES, MAX_COMMANDS, type ScoreEditReply } from './contract';
import type { Identity, IdentityResult } from './identity';
import { judge } from './judge';
import { composeTurn, HISTORY_MAX, INSTRUCTIONS, REQUEST_MAX } from './prompt';
import type { AssistantStore, JournalEntry, Quota, Throttled } from './store';

/**
 * Un tour `score.edit` (spec Chopy §5, §7) : corps borné, version du
 * catalogue, identité jugée par le HUB, plafond du mois, forfait du plan,
 * débit, puis le modèle et le juge. Seule une réponse `commands` compte au
 * forfait (maquette v2 §4 bis). Le client n'envoie jamais de prompt : le serveur le
 * compose.
 */

const targetSchema = z.object({
  scope: z.enum(['selection', 'measures', 'part', 'all']),
  fromMeasure: z.int().positive().optional(),
  toMeasure: z.int().positive().optional(),
  part: z.int().positive().optional(),
  staff: z.int().positive().optional(),
});
const commandSchema = z.object({ command: z.string().min(1).max(64), target: targetSchema.optional(), params: z.record(z.string(), z.unknown()).optional() });
const commandsSchema = z.array(commandSchema).max(MAX_COMMANDS);

/** En caractères, comme le compteur du navigateur (un emoji en vaut un) ; `max` en UTF-16 borne d'abord le coût. */
const fits = (text: string) => [...text].length <= REQUEST_MAX;

export const bodySchema = z.object({
  catalogVersion: z.string().regex(/^[0-9a-f]{8}$/),
  partKinds: z.array(z.string().min(1).max(32)).max(64),
  context: contextSchema,
  history: z.array(z.object({ request: z.string().max(2 * REQUEST_MAX).refine(fits), commands: commandsSchema })).max(HISTORY_MAX),
  request: z.string().trim().min(1).max(2 * REQUEST_MAX).refine(fits),
  /** Porté par la demande et son nouvel essai : ils comptent une fois. */
  requestId: z.uuid(),
  retry: z.object({ commands: commandsSchema, error: z.enum(ERROR_CODES) }).optional(),
});
export type ScoreEditBody = z.infer<typeof bodySchema>;

export type ErrorName = 'invalid_body' | 'unauthenticated' | 'support_session' | 'catalog_outdated' | 'assistant_paused' | 'assistant_unavailable';
export type Failure =
  | { status: 400 | 401 | 403 | 409 | 503; body: { error: ErrorName } }
  | { status: 402; body: { error: 'quota_exceeded'; quota: Quota } }
  | { status: 429; body: { error: 'rate_limited'; reason: Throttled['reason']; resetsAt: string } };
export type Outcome = { status: 200; body: ScoreEditReply & { quota: Quota } } | Failure;
export type QuotaOutcome = { status: 200; body: Quota } | Failure;

export interface ServiceDeps {
  identify: (cookie: string | undefined) => Promise<IdentityResult>;
  store: Pick<AssistantStore, 'spent' | 'quota' | 'throttle' | 'count' | 'retrying' | 'spend' | 'record'>;
  model: ModelClient;
  modelName: string;
  monthlyBudgetUsd: number;
  /** Alerte à 80 % du plafond ; ne lève pas. */
  alert: (text: string) => Promise<unknown>;
  now: () => Date;
  clock: () => number;
}

export const ALERT_RATIO = 0.8;

const fail = (status: 400 | 401 | 403 | 409 | 503, error: ErrorName): Failure => ({ status, body: { error } });

type Admitted = { identity: Identity; exported: CatalogExport; body: ScoreEditBody; quota: Quota };

async function identify(deps: ServiceDeps, cookie: string | undefined): Promise<Failure | Identity> {
  const who = await deps.identify(cookie);
  if (who.kind === 'anonymous') return fail(401, 'unauthenticated');
  if (who.kind === 'unavailable') return fail(503, 'assistant_unavailable');
  if (who.identity.support) return fail(403, 'support_session');
  return who.identity;
}

const quotaOf = (deps: ServiceDeps, { userId, plan, renewsAt }: Identity) => deps.store.quota(userId, plan, renewsAt, deps.now());

/** `GET /api/assistant/quota` : la jauge du bouton Forfait. */
export async function readQuota(deps: ServiceDeps, cookie: string | undefined): Promise<QuotaOutcome> {
  const identity = await identify(deps, cookie);
  if ('status' in identity) return identity;
  return { status: 200, body: await quotaOf(deps, identity) };
}

/** Tout ce qui se refuse avant d'appeler le modèle, du moins cher au plus cher. */
/** Le nouvel essai d'une demande déjà comptée : il ne recompte pas, donc le forfait épuisé ne le bloque pas. */
const retryOfCounted = (deps: ServiceDeps, { userId }: Identity, { retry, requestId, request }: ScoreEditBody) =>
  retry ? deps.store.retrying(userId, { requestId, request }) : Promise.resolve(false);

async function admit(deps: ServiceDeps, raw: unknown, cookie: string | undefined): Promise<Failure | Admitted> {
  const parsed = bodySchema.safeParse(raw);
  if (!parsed.success) return fail(400, 'invalid_body');
  const exported = CATALOGS.get(parsed.data.catalogVersion);
  if (!exported) return fail(409, 'catalog_outdated');
  const identity = await identify(deps, cookie);
  if ('status' in identity) return identity;
  const now = deps.now();
  if ((await deps.store.spent(now)) >= deps.monthlyBudgetUsd) return fail(503, 'assistant_paused');
  const quota = await quotaOf(deps, identity);
  if (quota.used >= quota.limit && !(await retryOfCounted(deps, identity, parsed.data))) return { status: 402, body: { error: 'quota_exceeded', quota } };
  const throttled = await deps.store.throttle(identity.userId, now);
  if (throttled) return { status: 429, body: { error: 'rate_limited', reason: throttled.reason, resetsAt: throttled.resetsAt.toISOString() } };
  return { identity, exported, body: parsed.data, quota };
}

async function complete(deps: ServiceDeps, { exported, body }: Admitted): Promise<{ completion: Completion; tools: ReturnType<typeof catalogFor>['tools'] } | ProviderError> {
  const catalog = catalogFor(exported, new Set(body.partKinds));
  const turn = composeTurn({ context: renderAssistantContext(body.context), history: body.history, request: body.request, retry: body.retry });
  try {
    return { completion: await deps.model.complete({ instructions: INSTRUCTIONS, catalog: catalog.text, tools: catalog.tools, turn }), tools: catalog.tools };
  } catch (error) {
    if (error instanceof ProviderError) return error;
    throw error;
  }
}

/** Ajoute le coût au mois et alerte une fois au franchissement de 80 %. */
async function spend(deps: ServiceDeps, usd: number, now: Date): Promise<void> {
  if (!(await deps.store.spend(usd, now, ALERT_RATIO * deps.monthlyBudgetUsd))) return;
  await deps.alert(`Assistant Chopy : ${Math.round(ALERT_RATIO * 100)} % du plafond mensuel de ${deps.monthlyBudgetUsd} $ atteint. Au plafond, la route rend 503 assistant_paused.`);
}

export async function scoreEdit(deps: ServiceDeps, raw: unknown, cookie: string | undefined): Promise<Outcome> {
  const admitted = await admit(deps, raw, cookie);
  if ('status' in admitted) return admitted;
  const start = deps.clock();
  const result = await complete(deps, admitted);
  const now = deps.now();
  const { body, identity, quota } = admitted;
  const base = { at: now, userId: identity.userId, catalogVersion: body.catalogVersion, model: deps.modelName, latencyMs: Math.round(deps.clock() - start), request: body.request, ...(body.retry ? { retry: body.retry.error } : {}) };
  if (result instanceof ProviderError) {
    await deps.store.record({ ...base, usage: null, costUsd: 0, result: 'provider_error', code: result.detail });
    return fail(503, 'assistant_unavailable');
  }
  const judged = judge(result.completion, result.tools);
  const cost = costUsd(deps.modelName, result.completion.usage);
  const entry: JournalEntry = { ...base, usage: result.completion.usage, costUsd: cost, result: judged.result, ...(judged.question ? { question: judged.question } : {}), ...('refuse' in judged.reply ? { code: judged.reply.refuse } : {}) };
  await deps.store.record(entry);
  await spend(deps, cost, now);
  const used = 'commands' in judged.reply ? await deps.store.count(identity.userId, { requestId: body.requestId, request: body.request, retry: Boolean(body.retry) }, identity.renewsAt, now) : quota.used;
  return { status: 200, body: { ...judged.reply, quota: { ...quota, used } } };
}
