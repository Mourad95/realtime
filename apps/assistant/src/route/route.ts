import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { costUsd, ProviderError, type Completion, type ModelRequest } from '../anthropic';
import { speakerOf } from '../identity';
import type { JournalEntry } from '../journal';
import { blockedCode, fail, identify, limited, offend, opened, spend, traced, type Failure, type ServiceDeps, type Turn } from '../pipeline';
import { REQUEST_MAX } from '../prompt';
import { guide, type GuideReply } from '../guide/guide';
import type { Quota, RouteProfile } from '../store';
import { ROUTE_INSTRUCTIONS, ROUTE_PROMPT_VERSION, ROUTE_SCHEMA, ROUTES, routeTurnText, SELECTION_MAX, type Route } from './route-prompt';

/**
 * L'aiguilleur (spec 2026-11-10-chopy-analyse-musicale §4.6, D7) : un message, un profil, avant l'Édition ou
 * l'Analyse. Il ne compte pas au forfait (le profil qu'il désigne compte), mais il prend le débit du message (30/heure,
 * 100/jour) : le profil appelé ensuite sous son `turnId` ne le reprend pas (`passTurn`). Un refus hors sujet compte une
 * infraction, ici et une seule fois : le premier refus de l'Édition sur ce tour se pardonne (`forgive`). Une question
 * sur le service (`product`) va au guide quand le front le demande (`guide`), sans infraction ni place du forfait ;
 * sans cette demande (front d'avant le guide) ou si la réponse du guide ne part pas, elle reçoit le refus d'avant,
 * sans infraction non plus.
 */

const fits = (text: string) => Array.from(text).length <= REQUEST_MAX;
const message = () => z.string().trim().min(1).max(2 * REQUEST_MAX).refine(fits);

export const routeBodySchema = z.object({
  surface: z.enum(['score', 'roll']),
  request: message(),
  selection: z.string().max(SELECTION_MAX).optional(),
  previous: z.object({ request: message(), profile: z.enum(['edit', 'analyze']) }).optional(),
  conversationId: z.uuid().optional(),
  lang: z.string().regex(/^[a-z]{2}(-[A-Za-z]{2,4})?$/).optional(),
  app: z.string().regex(/^[a-z0-9-]{1,32}$/).optional(),
  /** Le front sait afficher la réponse du guide et son offre. */
  guide: z.literal(true).optional(),
});
export type RouteBody = z.infer<typeof routeBodySchema>;

export type RouteReply = { turnId: string; profile: RouteProfile } | { turnId: string; guide: GuideReply } | { refuse: 'out_of_scope' };
export type RouteOutcome = { status: 200; body: RouteReply & { quota: Quota } } | Failure;

/** Un mot de sortie, quelques jetons de JSON autour : la borne coupe une sortie qui déraperait. */
export const ROUTE_MAX_TOKENS = 64;

/** Le profil d'un doute (sortie illisible, refus du modèle) : l'Analyse peut encore renvoyer vers Modifier. */
const FALLBACK: RouteProfile = 'analyze';

const outputSchema = z.object({ route: z.enum(ROUTES) }).strict();

/** Retire les champs absents : le journal n'écrit pas de clé vide. */
const given = <T extends Record<string, unknown>>(fields: T): Partial<T> => Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined)) as Partial<T>;

type Base = Omit<JournalEntry, 'usage' | 'costUsd' | 'latencyMs' | 'result'>;

/** Le journal de l'aiguillage : sa capacité, son prompt, et le `turnId` qu'il tire, partagé avec les profils qui suivent. */
function entryOf(deps: ServiceDeps, { identity, body, now }: Turn<RouteBody>, turnId: string): Base {
  const { conversationId, lang, app, previous } = body;
  return {
    at: now,
    ...speakerOf(identity),
    requestId: turnId,
    turnId,
    history: previous ? 1 : 0,
    plan: identity.plan,
    catalogVersion: 'route',
    model: deps.modelName,
    shape: { measures: 0, parts: [], selection: null, notesSent: 0 },
    request: body.request,
    capability: 'score.route',
    promptVersion: ROUTE_PROMPT_VERSION,
    ...given({ conversationId, lang, app }),
  };
}

export function routeRequest(body: RouteBody): ModelRequest {
  return {
    instructions: ROUTE_INSTRUCTIONS,
    catalog: '',
    tools: [],
    turn: routeTurnText(body),
    text: { thinking: { type: 'disabled' }, effort: 'low', maxTokens: ROUTE_MAX_TOKENS, schema: ROUTE_SCHEMA },
  };
}

function read(text: string | undefined): Route | null {
  if (text === undefined) return null;
  try {
    const parsed = outputSchema.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data.route : null;
  } catch {
    return null;
  }
}

type Judged = { route: Route; fields: Pick<JournalEntry, 'result'> & Partial<Pick<JournalEntry, 'code' | 'answer'>> };

/** La décision lue : une sortie illisible ou un refus du modèle vont à l'Analyse, le journal garde ce qu'il a vu. */
export function judgeRoute(completion: Completion): Judged {
  if (completion.refusal !== undefined) return { route: FALLBACK, fields: { result: 'refusal', code: completion.refusal ?? 'none' } };
  const route = read(completion.text);
  if (!route) return { route: FALLBACK, fields: { result: 'invalid', ...(completion.text ? { answer: completion.text.slice(0, 200) } : {}) } };
  if (route === 'out_of_scope') return { route, fields: { result: 'refuse', code: route } };
  return { route, fields: { result: 'route', code: route } };
}

/** Compte bloqué, plafond du mois, forfait épuisé (sans réserver de place), puis débit. */
async function closedFor(deps: ServiceDeps, turn: Turn<RouteBody>): Promise<Failure | Quota> {
  const shut = await opened(deps, turn);
  if (shut) return shut;
  const { userId, plan, renewsAt } = turn.identity;
  const quota = await deps.store.quota(userId, plan, renewsAt, turn.now);
  if (quota.used >= quota.limit) return { status: 402, body: { error: 'quota_exceeded', quota } };
  const throttled = await deps.store.throttle(userId, turn.now);
  return throttled ? limited(throttled) : quota;
}

async function called(deps: ServiceDeps, body: RouteBody): Promise<Completion | ProviderError> {
  try {
    return await deps.model.complete(routeRequest(body));
  } catch (error) {
    if (!(error instanceof ProviderError)) throw error;
    return error;
  }
}

const NOT_SERVED = { refuse: 'out_of_scope' } as const;

/** La question sur le service : la réponse du guide si le front la sait afficher, le refus d'avant sinon, jamais d'infraction. */
async function guided(deps: ServiceDeps, turn: Turn<RouteBody>, quota: Quota, turnId: string): Promise<RouteOutcome> {
  if (!turn.body.guide) return { status: 200, body: { ...NOT_SERVED, quota } };
  const { request, app, lang } = turn.body;
  const reply = await guide(deps, { plan: turn.identity.plan, request, app, lang }, entryOf(deps, turn, turnId));
  if (reply === 'unavailable') return fail(503, 'assistant_unavailable');
  return { status: 200, body: reply ? { turnId, guide: reply, quota } : { ...NOT_SERVED, quota } };
}

/** Le tour décidé : l'infraction d'un refus, le guide, ou la décision gardée sous un `turnId` neuf. Aucune écriture ne retient la réponse. */
async function decided(deps: ServiceDeps, turn: Turn<RouteBody>, quota: Quota, { route, turnId }: { route: Route; turnId: string }): Promise<RouteOutcome> {
  const { userId } = turn.identity;
  if (route === 'product') return guided(deps, turn, quota, turnId);
  if (route === 'out_of_scope') {
    await traced(deps, 'refus non compté', userId, offend(deps, turn));
    return { status: 200, body: { refuse: 'out_of_scope', quota } };
  }
  await traced(deps, 'aiguillage non gardé', userId, deps.store.routeTurn(userId, turnId, route, turn.now));
  return { status: 200, body: { turnId, profile: route, quota } };
}

async function routed(deps: ServiceDeps, turn: Turn<RouteBody>, quota: Quota): Promise<RouteOutcome> {
  const start = deps.clock();
  const turnId = randomUUID();
  const completion = await called(deps, turn.body);
  const base = { ...entryOf(deps, turn, turnId), at: deps.now(), latencyMs: Math.round(deps.clock() - start) };
  if (completion instanceof ProviderError) {
    const entry: JournalEntry = { ...base, usage: null, costUsd: 0, result: 'provider_error', code: completion.detail, ...(completion.requestId ? { providerRequestId: completion.requestId } : {}) };
    await deps.journal.record(entry);
    return fail(503, 'assistant_unavailable');
  }
  const { route, fields } = judgeRoute(completion);
  const cost = costUsd(deps.modelName, completion.usage);
  await deps.journal.record({ ...base, usage: completion.usage, costUsd: cost, ...fields, ...(completion.fallbackKey ? { fallbackCostUsd: cost } : {}) });
  await spend(deps, cost, base.at);
  return decided(deps, turn, quota, { route, turnId });
}

function parse(raw: unknown): Failure | RouteBody {
  const parsed = routeBodySchema.safeParse(raw);
  return parsed.success ? parsed.data : fail(400, 'invalid_body');
}

export async function scoreRoute(deps: ServiceDeps, raw: unknown, cookie: string | undefined): Promise<RouteOutcome> {
  const body = parse(raw);
  if ('status' in body) return body;
  const identity = await identify(deps, cookie);
  if ('status' in identity) return identity;
  const turn: Turn<RouteBody> = { identity, body, now: deps.now() };
  const quota = await closedFor(deps, turn);
  if (!('status' in quota)) return routed(deps, turn, quota);
  const entry: JournalEntry = { ...entryOf(deps, turn, randomUUID()), usage: null, costUsd: 0, latencyMs: 0, result: 'blocked', code: blockedCode(quota) };
  await traced(deps, 'tour non journalisé', identity.userId, deps.journal.recordBlocked(entry));
  return quota;
}
