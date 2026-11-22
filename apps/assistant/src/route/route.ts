import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { costUsd, ProviderError, type Completion, type ModelRequest } from '../anthropic';
import { guideOf, speakerOf, UNKNOWN_GUIDE, type GuideBlock, type IdentityOptions } from '../identity';
import type { JournalEntry } from '../journal';
import { digestOf, type NotesDigest } from '../notes';
import { blockedCode, fail, identify, limited, offend, opened, spend, traced, type Failure, type ServiceDeps, type Turn } from '../pipeline';
import { REQUEST_MAX } from '../prompt';
import { linkSchema, pageSchema } from '../guide/context';
import { answered, guide, type GuideReply } from '../guide/guide';
import { slotAnswerSchema, slotsSchema, type SlotAnswer } from '../guide/questionnaire';
import { looseCommands, memorySchema } from '../memory-schema';
import type { Questions, Quota, RouteProfile } from '../store';
import { ROUTE_INSTRUCTIONS, ROUTE_PROMPT_VERSION, ROUTE_SCHEMA, ROUTES, routeTurnText, SELECTION_MAX, type Route } from './route-prompt';

/**
 * L'aiguilleur (spec 2026-11-10-chopy-analyse-musicale §4.6, D7) : un message, un profil, avant l'Édition ou
 * l'Analyse. Il ne compte pas au forfait (le profil qu'il désigne compte), mais il prend le débit du message (30/heure,
 * 100/jour) : le profil appelé ensuite sous son `turnId` ne le reprend pas (`passTurn`). Un refus hors sujet compte une
 * infraction, ici et une seule fois : le premier refus de l'Édition sur ce tour se pardonne (`forgive`). Une question
 * sur le service (`product`) va au guide quand le front le demande (`guide`), sans infraction ni place du forfait ;
 * sans cette demande (front d'avant le guide) ou si la réponse du guide ne part pas, elle reçoit le refus d'avant,
 * sans infraction non plus.
 *
 * Le guide a son compteur (`store.askQuestion`, les « questions » du mois) : un tour de guide ne dépend plus du forfait
 * d'édition, que seuls les profils `edit`, `analyze` et `both` testent (402 `quota_exceeded`). Sur le HUB
 * (`surface: 'hub'`) et quand la demande répond à une question du guide (`answer`), l'aiguilleur est sauté : le guide
 * reçoit le message et dit lui-même `out_of_scope`. Une puce du questionnaire (guide 3) ne passe même pas par le modèle :
 * le code pose la question suivante (`answered`), sans décompter de question.
 *
 * Une réponse à une précision de l'Analyse (`answering`) ne quitte l'Analyse que pour le guide : toute autre route garde
 * `analyze`, sans infraction ici (le refus de l'Analyse compte seul).
 */

const fits = (text: string) => Array.from(text).length <= REQUEST_MAX;
const message = () => z.string().trim().min(1).max(2 * REQUEST_MAX).refine(fits);

export const routeBodySchema = z.object({
  /** `score` et `roll` : l'éditeur ouvert sur l'une ou l'autre surface ; `editor` : l'éditeur, surface `score` ; `hub` : hors de l'éditeur. */
  surface: z.enum(['score', 'roll', 'editor', 'hub']),
  request: message(),
  selection: z.string().max(SELECTION_MAX).optional(),
  previous: z.object({ request: message(), profile: z.enum(['edit', 'analyze']) }).optional(),
  /**
   * `true` : la demande répond à une précision de l'Analyse, qui l'attend. Seul le guide la détourne (`product`) ; toute
   * autre issue, refus compris, garde `analyze` sous le tour neuf, sans infraction : le refus de l'Analyse compte seul, et
   * elle repart sous ce tour sans reprendre de débit (revue de la PR front 3221, fils 22853-22855).
   */
  answering: z.literal(true).optional(),
  conversationId: z.uuid().optional(),
  lang: z.string().regex(/^[a-z]{2}(-[A-Za-z]{2,4})?$/).optional(),
  app: z.string().regex(/^[a-z0-9-]{1,32}$/).optional(),
  /**
   * `true` : le front sait afficher la réponse simple du guide et son offre. `2` : il sait aussi `cancel` et `human`. `3` : il
   * conduit aussi le questionnaire (`ask` à puces, `route` avec sa carte récapitulative). Le HUB sait `cancel` et `human`.
   */
  guide: z.union([z.literal(true), z.literal(2), z.literal(3)]).optional(),
  /** Où est l'utilisateur : valeurs fermées, une valeur inconnue devient absente (`guide/context.ts`). */
  page: pageSchema.optional(),
  /** Titre et auteur d'un lien collé : texte non fiable, borné. */
  link: linkSchema.optional(),
  /** La mémoire commune de la conversation (`memory.ts`) : le guide la reçoit comme l'Analyse. */
  history: memorySchema(looseCommands).optional(),
  /** La puce cliquée du questionnaire : la question et le choix, dans son vocabulaire fermé. L'aiguilleur est sauté. */
  answer: slotAnswerSchema.optional(),
  /** Les réponses déjà données au questionnaire de cette conversation, que le front garde et renvoie. */
  answers: slotsSchema.optional(),
});
export type RouteBody = z.infer<typeof routeBodySchema>;

export type RouteReply = { turnId: string; profile: RouteProfile } | { turnId: string; guide: GuideReply; questions: Questions } | { refuse: 'out_of_scope' };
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
  const { conversationId, lang, app, previous, history } = body;
  return {
    at: now,
    ...speakerOf(identity),
    requestId: turnId,
    turnId,
    history: history?.length ?? (previous ? 1 : 0),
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
    turn: routeTurnText({ ...body, surface: body.surface === 'roll' ? 'roll' : 'score' }),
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

/** Compte bloqué, puis débit. Le forfait d'édition ne se teste pas ici : seuls les profils d'édition le comptent (`decided`). */
async function closedFor(deps: ServiceDeps, turn: Turn<RouteBody>): Promise<Failure | Quota> {
  const shut = await opened(deps, turn);
  if (shut) return shut;
  const { userId, plan, renewsAt } = turn.identity;
  const quota = await deps.store.quota(userId, plan, renewsAt, turn.now);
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

const appOf = ({ body }: Turn<RouteBody>): string | undefined => body.page?.app ?? body.app;
const isHub = ({ body }: Turn<RouteBody>): boolean => body.surface === 'hub';
/** Le front sait afficher `cancel` et `human` : le HUB toujours, l'éditeur quand il le dit (`guide: 2` ou plus). */
const formsServed = (turn: Turn<RouteBody>): boolean => isHub(turn) || turn.body.guide === 2 || turn.body.guide === 3;
/** Le front conduit le questionnaire (`guide: 3`), sur le HUB comme dans l'éditeur. */
const questionnaireServed = (turn: Turn<RouteBody>): boolean => turn.body.guide === 3;

/** Le bloc du guide : sur le HUB, l'identité l'a déjà rendu ; dans l'éditeur, un second appel, seulement ici. Illisible : `unknown`. */
async function guideBlockOf(deps: ServiceDeps, turn: Turn<RouteBody>, cookie: string | undefined): Promise<GuideBlock> {
  if (isHub(turn)) return guideOf(turn.identity);
  const options: IdentityOptions = { for: 'guide', ...(appOf(turn) ? { app: appOf(turn) } : {}) };
  const who = await deps.identify(cookie, options);
  return who.kind === 'user' ? guideOf(who.identity) : UNKNOWN_GUIDE;
}

/** Le carnet du compte, digéré pour le prompt ; un carnet illisible laisse le guide sans, le tour continue. */
async function notesOf(deps: ServiceDeps, turn: Turn<RouteBody>): Promise<NotesDigest | null> {
  const { userId } = turn.identity;
  const notes = await deps.notes.read(userId, turn.now).catch((error: unknown) => {
    deps.logFailure(`carnet non lu, utilisateur ${userId}`, error);
    return null;
  });
  return digestOf(notes, turn.now);
}

/** Rend la question décomptée quand le guide n'a rien dit (réponse perdue, hors sujet) : la place revient à l'utilisateur. */
const giveBack = (deps: ServiceDeps, turn: Turn<RouteBody>) => traced(deps, 'question non rendue', turn.identity.userId, deps.store.releaseQuestion(turn.identity.userId, turn.identity.renewsAt, turn.now));

/** Les questions épuisées : le refus typé, distinct du forfait d'édition, que le front lit. */
async function questionsClosed(deps: ServiceDeps, turn: Turn<RouteBody>, turnId: string): Promise<RouteOutcome> {
  const { userId, plan, renewsAt } = turn.identity;
  const questions = await deps.store.questions(userId, plan, renewsAt, turn.now);
  const failure: Failure = { status: 402, body: { error: 'questions_exceeded', questions } };
  const entry: JournalEntry = { ...entryOf(deps, turn, turnId), usage: null, costUsd: 0, latencyMs: 0, result: 'blocked', code: blockedCode(failure) };
  await traced(deps, 'tour non journalisé', userId, deps.journal.recordBlocked(entry));
  return failure;
}

/** Ce qui accompagne le tour d'une étape à l'autre : le quota lu, l'id du tour, le cookie pour le second appel d'identité. */
interface Step {
  quota: Quota;
  turnId: string;
  cookie: string | undefined;
  /** L'instant de la demande (`deps.clock`), pour l'échéance du tour que le guide respecte (`TURN_DEADLINE_MS`). */
  started: number;
}

/** Une puce du questionnaire : la question suivante ou la route, du code seul ; les questions du mois sont lues, pas décomptées. */
async function chipped(deps: ServiceDeps, turn: Turn<RouteBody>, step: Step, answer: SlotAnswer): Promise<RouteOutcome> {
  const { quota, turnId } = step;
  const { userId, plan, renewsAt } = turn.identity;
  const questions = await deps.store.questions(userId, plan, renewsAt, turn.now);
  const reply = await answered(deps, entryOf(deps, turn, turnId), turn.body.answers, answer);
  return { status: 200, body: { turnId, guide: reply, quota, questions } };
}

/** La réponse du guide : une question décomptée d'abord (atomique), puis le modèle ; le front d'avant le guide reçoit le refus d'avant, sans rien décompter. */
async function guided(deps: ServiceDeps, turn: Turn<RouteBody>, step: Step): Promise<RouteOutcome> {
  const { quota, turnId, cookie } = step;
  if (!turn.body.guide && !isHub(turn)) return { status: 200, body: { ...NOT_SERVED, quota } };
  if (questionnaireServed(turn) && turn.body.answer) return chipped(deps, turn, step, turn.body.answer);
  const { userId, plan, renewsAt } = turn.identity;
  const questions = await deps.store.askQuestion(userId, plan, renewsAt, turn.now);
  if (!questions) return questionsClosed(deps, turn, turnId);
  const { request, app, lang, link, history } = turn.body;
  const [block, notes] = await Promise.all([guideBlockOf(deps, turn, cookie), notesOf(deps, turn)]);
  const input = { plan, request, app: appOf(turn) ?? app, lang, page: turn.body.page, link, history, answers: turn.body.answers, ...block, notes, questionsLeft: questions.limit - questions.used, forms: formsServed(turn), questionnaire: questionnaireServed(turn) };
  const reply = await guide(deps, input, entryOf(deps, turn, turnId), step.started);
  if (reply === 'unavailable') {
    await giveBack(deps, turn);
    return fail(503, 'assistant_unavailable');
  }
  if (reply === 'refuse') {
    await giveBack(deps, turn);
    return refused(deps, turn, step);
  }
  if (!reply) {
    await giveBack(deps, turn);
    return { status: 200, body: { ...NOT_SERVED, quota } };
  }
  return { status: 200, body: { turnId, guide: reply, quota, questions } };
}

/** Le forfait d'édition épuisé : 402 pour l'Édition et l'Analyse, que l'aiguillage vient de désigner. */
async function editClosed(deps: ServiceDeps, turn: Turn<RouteBody>, quota: Quota, turnId: string): Promise<RouteOutcome> {
  const failure: Failure = { status: 402, body: { error: 'quota_exceeded', quota } };
  const entry: JournalEntry = { ...entryOf(deps, turn, turnId), usage: null, costUsd: 0, latencyMs: 0, result: 'blocked', code: blockedCode(failure) };
  await traced(deps, 'tour non journalisé', turn.identity.userId, deps.journal.recordBlocked(entry));
  return failure;
}

/** La décision gardée sous le `turnId` neuf, que le profil désigné reprend sans débit ; forfait épuisé, le 402. */
async function kept(deps: ServiceDeps, turn: Turn<RouteBody>, { quota, turnId }: Step, profile: RouteProfile): Promise<RouteOutcome> {
  if (quota.used >= quota.limit) return editClosed(deps, turn, quota, turnId);
  const { userId } = turn.identity;
  await traced(deps, 'aiguillage non gardé', userId, deps.store.routeTurn(userId, turnId, profile, turn.now));
  return { status: 200, body: { turnId, profile, quota } };
}

/** Un refus, de l'aiguilleur ou du guide : l'infraction comptée, sauf sur une réponse à une précision de l'Analyse, qui y reste. */
async function refused(deps: ServiceDeps, turn: Turn<RouteBody>, step: Step): Promise<RouteOutcome> {
  if (turn.body.answering) return kept(deps, turn, step, 'analyze');
  await traced(deps, 'refus non compté', turn.identity.userId, offend(deps, turn));
  return { status: 200, body: { refuse: 'out_of_scope', quota: step.quota } };
}

/** Le tour décidé : l'infraction d'un refus, le guide, ou la décision gardée sous un `turnId` neuf. Aucune écriture ne retient la réponse. */
async function decided(deps: ServiceDeps, turn: Turn<RouteBody>, step: Step, route: Route): Promise<RouteOutcome> {
  if (route === 'product') return guided(deps, turn, step);
  if (route === 'out_of_scope') return refused(deps, turn, step);
  return kept(deps, turn, step, turn.body.answering ? 'analyze' : route);
}

async function routed(deps: ServiceDeps, turn: Turn<RouteBody>, step: Omit<Step, 'turnId'>): Promise<RouteOutcome> {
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
  return decided(deps, turn, { ...step, turnId }, route);
}

function parse(raw: unknown): Failure | RouteBody {
  const parsed = routeBodySchema.safeParse(raw);
  return parsed.success ? parsed.data : fail(400, 'invalid_body');
}

/** Aiguilleur sauté : le HUB n'a pas d'édition à désigner, et une réponse à une question du guide reste au guide. */
const skipsRouter = (turn: Turn<RouteBody>): boolean => isHub(turn) || (turn.body.answer !== undefined && turn.body.guide === 3);

export async function scoreRoute(deps: ServiceDeps, raw: unknown, cookie: string | undefined): Promise<RouteOutcome> {
  const started = deps.clock();
  const body = parse(raw);
  if ('status' in body) return body;
  const hub = body.surface === 'hub';
  const app = body.page?.app ?? body.app;
  // Sur le HUB, l'identité enrichie est le seul appel du tour ; dans l'éditeur, le bloc du guide n'est lu qu'après `product`.
  const identity = await identify(deps, cookie, hub ? { for: 'guide', ...(app ? { app } : {}) } : undefined);
  if ('status' in identity) return identity;
  const turn: Turn<RouteBody> = { identity, body, now: deps.now() };
  const quota = await closedFor(deps, turn);
  if (!('status' in quota)) {
    if (skipsRouter(turn)) return guided(deps, turn, { quota, turnId: randomUUID(), cookie, started });
    return routed(deps, turn, { quota, cookie, started });
  }
  const entry: JournalEntry = { ...entryOf(deps, turn, randomUUID()), usage: null, costUsd: 0, latencyMs: 0, result: 'blocked', code: blockedCode(quota) };
  await traced(deps, 'tour non journalisé', identity.userId, deps.journal.recordBlocked(entry));
  return quota;
}
