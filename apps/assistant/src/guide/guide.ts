import { z } from 'zod';
import { addedUsage, costUsd, DEADLINE_MS, MIN_ATTEMPT_MS, ProviderError, WRITE_DEADLINE_MS, type Completion, type ModelRequest } from '../anthropic';
import { CANARY } from '../analysis/prompt';
import { guardCode, guardFault, maskCanary } from '../analysis/guard';
import { ANSWER_MAX, type JournalEntry } from '../journal';
import { isEmptyNote, type Need, type NoteWrite, type NotesDigest } from '../notes';
import { spend, traced, type ServiceDeps } from '../pipeline';
import { codedSayFault, sayCode } from '../say';
import type { Plan } from '../store';
import { IDENTITY_TIMEOUT_MS, type ConversionDigest, type GuideAccount } from '../identity';
import { ASK_QUESTIONS, ASK_VOCAB, DIFFICULTIES, isChoice, LEVEL_APPS, modesOf, REQUIRED_QUALIFICATIONS, ROUTE_APPS, ROUTE_MODES, ROUTE_SOURCES, type Answers, type AskChoice, type AskQuestion, type Difficulty, type RouteApp, type RouteMode, type RouteSource } from './context';
import { GUIDE_APPS, GUIDE_PROMPT_VERSION, GUIDE_SCHEMA, guideInstructions, guideTurnText, OFFERS, type GuideApp, type GuideTurn, type Offer } from './guide-prompt';

/**
 * Le guide (route `product` de l'aiguilleur, ou tout message du HUB) : une réponse simple (une phrase, l'app, l'offre), une
 * question à choix fermés (`ask`), une route vers une app (`route`), ou un code fixe (`cancel`, `human`) dont le texte ne vient
 * jamais du modèle. Il ne compte pas au forfait d'édition (il décompte une question, `store.askQuestion`) ni comme infraction,
 * sauf `out_of_scope` ; son coût va au plafond du mois. Une phrase rejetée ou un refus du modèle rendent `null` :
 * l'aiguilleur répond alors le refus d'avant, sans infraction. Journal : capacité `score.guide`, sous le `turnId` et le
 * `requestId` de l'aiguillage, horodaté après l'entrée de l'aiguillage. Les pouces sous une réponse du guide (hub/front `chopyAsk.ts`,
 * `guidedOf`) envoient ce `requestId` : `AssistantJournal.vote` note l'entrée la plus récente, celle du guide.
 */

export const GUIDE_SAY_MAX = 700;
/** Sans réflexion : une phrase, une question ou une route tiennent dans 800 jetons. Avec réflexion (`low`), la réflexion compte dans le plafond. */
export const GUIDE_MAX_TOKENS = 800;
export const GUIDE_THINKING_MAX_TOKENS = 4000;

export type GuideThinking = 'off' | 'low';

/** La route que le front suit : l'app, la source, le mode et, pour un arrangement à niveau, la difficulté. */
export interface GuideRoute {
  app: RouteApp;
  source: RouteSource;
  mode: RouteMode;
  difficulty?: Difficulty;
}

/**
 * Ce que le guide rend au front (`guide` de la réponse de l'aiguilleur). `say` reste lisible tel quel par un front d'avant
 * les nouvelles formes ; `cancel` et `human` ne portent aucun texte du modèle.
 */
export type GuideReply =
  | { kind: 'say'; say: string; offer: Offer; app: GuideApp }
  | { kind: 'ask'; question: AskQuestion; choices: AskChoice[] }
  | { kind: 'route'; say: string; route: GuideRoute }
  | { kind: 'cancel'; periodEnd: string | null; pauseEligible: boolean; billedBy: GuideAccount['billedBy']; interval: GuideAccount['interval'] }
  | { kind: 'human'; lastConversionId?: string };

const text = z.string();
const qualification = <T extends readonly [string, ...string[]]>(values: T) => z.enum([...values, 'unknown'] as unknown as [string, ...string[]]);
const replySchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('say'), language: text, say: text, offer: z.enum(OFFERS), app: z.enum(GUIDE_APPS) }).strict(),
  z.object({ kind: z.literal('ask'), question: z.enum(ASK_QUESTIONS as [AskQuestion, ...AskQuestion[]]), choices: z.array(text) }).strict(),
  z
    .object({
      kind: z.literal('route'),
      language: text,
      say: text,
      app: z.enum(ROUTE_APPS),
      source: z.enum(ROUTE_SOURCES),
      mode: z.enum(ROUTE_MODES),
      difficulty: z.enum(['none', ...DIFFICULTIES]),
      format: qualification(ASK_VOCAB.format),
      content: qualification(ASK_VOCAB.content),
    })
    .strict(),
  z.object({ kind: z.literal('cancel') }).strict(),
  z.object({ kind: z.literal('human') }).strict(),
  z.object({ kind: z.literal('out_of_scope') }).strict(),
]);
/** Le besoin dit : un besoin illisible se perd, jamais la réponse qu'il accompagne. */
const needSchema = z
  .object({ instrument_app: z.enum([...ROUTE_APPS, 'unknown']), content: qualification(ASK_VOCAB.content), format: qualification(ASK_VOCAB.format) })
  .strict()
  .optional()
  .catch(undefined);
const outputSchema = z.object({ reply: replySchema, need: needSchema }).strict();
type Output = z.infer<typeof replySchema>;
type RawNeed = z.infer<typeof needSchema> | undefined;

/** Le rang des offres : une offre au rang du forfait courant, ou en dessous, ne se propose pas. Un compte PianoGo seul n'a aucun forfait de conversion. */
const RANK: Record<Plan | Offer | 'pianogo', number> = { none: 0, free: 0, pianogo: 0, solo: 1, galaxy: 2, universe: 3 };
export const offerFor = (offer: Offer, plan: Plan | 'pianogo'): Offer => (RANK[offer] > RANK[plan] ? offer : 'none');

/** L'app où l'utilisateur se trouve déjà ne se propose pas : le bouton « Ouvrir » ne mènerait nulle part. */
export const appFor = (app: GuideApp, current?: string): GuideApp => (app === current ? 'none' : app);

/** Le code du journal d'une réponse simple : l'offre, puis l'app conseillée après un `+` quand il y en a une (`galaxy+bandconvert`). */
export const guideCode = ({ offer, app }: Pick<Extract<GuideReply, { kind: 'say' }>, 'offer' | 'app'>): string => (app === 'none' ? offer : `${offer}+${app}`);

/** Le code du journal de chaque forme : `ask:format=pdf,midi`, `route:pianoconvert/arrangement/youtube/simplified`, `cancel`, `human`. */
export function codeOf(reply: GuideReply): string {
  switch (reply.kind) {
    case 'say':
      return guideCode(reply);
    case 'ask':
      return `ask:${reply.question}=${reply.choices.join(',')}`;
    case 'route':
      return ['route', [reply.route.app, reply.route.mode, reply.route.source, reply.route.difficulty].filter(Boolean).join('/')].join(':');
    default:
      return reply.kind;
  }
}

export function guideRequest(turn: GuideTurn, thinking: GuideThinking = 'off'): ModelRequest {
  return {
    instructions: guideInstructions(),
    catalog: '',
    tools: [],
    turn: guideTurnText(turn),
    text:
      thinking === 'low'
        ? { thinking: { type: 'adaptive', display: 'summarized' }, effort: 'low', maxTokens: GUIDE_THINKING_MAX_TOKENS, schema: GUIDE_SCHEMA, cacheInstructions: true }
        : { thinking: { type: 'disabled' }, effort: 'low', maxTokens: GUIDE_MAX_TOKENS, schema: GUIDE_SCHEMA, cacheInstructions: true },
  };
}

type Fields = Pick<JournalEntry, 'result'> & Partial<Pick<JournalEntry, 'code' | 'answer'>>;
/** `refuse` : le guide dit hors sujet (une infraction, comme l'aiguilleur). `need` : le besoin dit, validé, pour le carnet. */
export type Judged = { reply: GuideReply | 'refuse' | null; fields: Fields; need?: Need };

/** Ce que le jugement sait du tour : le forfait des offres, l'app courante, les formes servies, les réponses, le compte. */
export interface JudgeContext {
  offerPlan: Plan | 'pianogo';
  current?: string;
  forms?: boolean;
  answers?: Answers;
  account?: GuideAccount | 'unknown';
  lastConversion?: ConversionDigest | null | 'unknown';
}

const clipped = (text: string) => maskCanary(text, CANARY).slice(0, ANSWER_MAX);

function read(text: string | undefined): { reply: Output; need?: RawNeed } | null {
  if (text === undefined) return null;
  try {
    const parsed = outputSchema.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/** Le canari d'abord (le texte rejeté part au journal masqué), puis le contrôle du texte, puis la garde de l'Analyse. */
function faultOf(say: string): string | null {
  const guard = guardFault(say, CANARY);
  if (guard === 'canary') return guardCode(guard);
  const text = codedSayFault(say, GUIDE_SAY_MAX);
  if (text) return sayCode(text);
  return guard ? guardCode(guard) : null;
}

const judgedReply = (reply: GuideReply, answer?: string): Judged => ({ reply, fields: { result: 'say', code: codeOf(reply), ...(answer ? { answer: clipped(answer) } : {}) } });
const invalid = (code: string, answer?: string): Judged => ({ reply: null, fields: { result: 'invalid', code, ...(answer ? { answer: clipped(answer) } : {}) } });

/** Une question à poser : les choix du vocabulaire fermé, sans doublon ; deux au moins, sinon la question ne sert à rien. */
function askOf(question: AskQuestion, wanted: readonly string[] | null, answers: Answers = {}): GuideReply | null {
  if (answers[question]) return null;
  if (question === 'level' && REQUIRED_QUALIFICATIONS.some((required) => !answers[required])) return null;
  const choices = [...new Set(wanted ?? ASK_VOCAB[question])].filter((choice): choice is AskChoice => isChoice(question, choice));
  return choices.length >= 2 ? { kind: 'ask', question, choices } : null;
}

function qualifiedBy(output: Extract<Output, { kind: 'route' }>, given: Answers = {}): Answers {
  return { ...(output.format !== 'unknown' ? { format: output.format as AskChoice } : {}), ...(output.content !== 'unknown' ? { content: output.content as AskChoice } : {}), ...given };
}

function refusedBy(app: RouteApp, mode: RouteMode, source: RouteSource): 'mode' | 'source' | null {
  if (!modesOf(app).includes(mode)) return 'mode';
  return app === 'scoreconvert' && source !== 'file' ? 'source' : null;
}

function difficultyOf(output: Extract<Output, { kind: 'route' }>): string | undefined {
  return output.mode === 'arrangement' && LEVEL_APPS.includes(output.app) && output.difficulty !== 'none' ? output.difficulty : undefined;
}

/** La route revalidée par le code : les modes de l'app, la source de ScoreConvert, la difficulté d'un arrangement à niveau. */
function routeOf(output: Extract<Output, { kind: 'route' }>, context: JudgeContext): Judged {
  const { app, source, mode, say } = output;
  const answers = qualifiedBy(output, context.answers);
  const missing = REQUIRED_QUALIFICATIONS.find((question) => !answers[question]);
  if (missing) {
    const ask = askOf(missing, null, context.answers);
    return ask ? judgedReply(ask, say) : invalid('route_unqualified', say);
  }
  const refused = refusedBy(app, mode, source);
  if (refused) {
    const simple = { kind: 'say', say, offer: 'none', app: appFor(app, context.current) } as const;
    return { reply: simple, fields: { result: 'say', code: `route_refused:${refused}`, answer: clipped(say) } };
  }
  const difficulty = difficultyOf(output);
  return judgedReply({ kind: 'route', say, route: { app, source, mode, ...(difficulty ? { difficulty: difficulty as Difficulty } : {}) } }, say);
}

/** Le code fixe de l'annulation : les faits du compte, sans phrase du modèle. Sans compte lisible, c'est le mail à l'équipe. */
function cancelOf(context: JudgeContext): Judged {
  const { account } = context;
  if (!account || account === 'unknown') return { reply: { kind: 'human', ...lastIdField(context) }, fields: { result: 'say', code: 'human:no_account' } };
  return judgedReply({ kind: 'cancel', periodEnd: account.periodEnd, pauseEligible: account.pauseEligible, billedBy: account.billedBy, interval: account.interval });
}

const lastIdOf = ({ lastConversion }: JudgeContext): string | undefined => (lastConversion && lastConversion !== 'unknown' ? lastConversion.id : undefined);
const lastIdField = (context: JudgeContext) => (lastIdOf(context) ? { lastConversionId: lastIdOf(context) } : {});

const known = (value: string | undefined): string | undefined => (value && value !== 'unknown' ? value : undefined);
const firstKnown = (...values: (string | undefined)[]) => values.map(known).find((value) => value !== undefined);

/**
 * Le besoin à garder : ce que le modèle a relevé, sous ce que la route qualifie, sous les réponses données (`answers`), qui
 * l'emportent. Des valeurs fermées seulement ; `undefined` quand rien n'est dit.
 */
export function needOf(raw: RawNeed, output: Output, answers: Answers = {}): Need | undefined {
  const said: Partial<NonNullable<RawNeed>> = raw ?? {};
  const routed: { content?: string; format?: string } = output.kind === 'route' ? output : {};
  const entries = Object.entries({
    app: known(said.instrument_app),
    content: firstKnown(answers.content, routed.content, said.content),
    format: firstKnown(answers.format, routed.format, said.format),
  }).filter(([, value]) => value !== undefined);
  return entries.length ? (Object.fromEntries(entries) as Need) : undefined;
}

/** La réponse jugée : ce qui part au front, et ce qu'en garde le journal (canari masqué, même illisible). */
export function judgeGuide(completion: Completion, context: JudgeContext): Judged {
  if (completion.refusal !== undefined) return { reply: null, fields: { result: 'refusal', code: completion.refusal ?? 'none' } };
  const parsed = read(completion.text);
  if (!parsed) return { reply: null, fields: { result: 'invalid', ...(completion.text ? { answer: clipped(completion.text) } : {}) } };
  const output = parsed.reply;
  if (output.kind === 'out_of_scope') return { reply: 'refuse', fields: { result: 'refuse', code: 'out_of_scope' } };
  if (context.forms === false && output.kind !== 'say') return invalid('form_not_served');
  const judged = judgeForm(output, context);
  const need = judged.reply ? needOf(parsed.need, output, context.answers) : undefined;
  return need ? { ...judged, need } : judged;
}

/**
 * Ce que le tour apporte au carnet : le besoin qui diffère du carnet lu, la route suivie, l'offre proposée. Un besoin que le
 * modèle ne fait que répéter n'est pas réécrit.
 */
export function noteOf(reply: GuideReply, need: Need = {}, notes?: NotesDigest | null): NoteWrite {
  const fresh = Object.fromEntries(Object.entries(need).filter(([key, value]) => notes?.need[key as keyof Need] !== value)) as Need;
  const { route } = reply.kind === 'route' ? reply : { route: undefined };
  return {
    need: fresh,
    ...(route ? { route: { app: route.app, mode: route.mode, ...(route.difficulty ? { difficulty: route.difficulty } : {}) } } : {}),
    ...(reply.kind === 'say' && reply.offer !== 'none' ? { offer: reply.offer } : {}),
  };
}

/**
 * Le carnet après le tour, en parallèle du journal : il ne retient que ce qui part au front. Un tour sans rien de neuf
 * repousse l'expiration d'un carnet existant et n'en crée pas ; une écriture en échec n'empêche pas la réponse.
 */
type Noted = Pick<Judged, 'reply' | 'need'> & { userId: string; notes?: NotesDigest | null; at: Date };
async function noted(deps: ServiceDeps, { userId, reply, need, notes, at }: Noted): Promise<void> {
  if (!reply || reply === 'refuse') return;
  const write = noteOf(reply, need, notes);
  if (isEmptyNote(write) && !notes) return;
  await traced(deps, 'carnet non écrit', userId, deps.notes.record(userId, write, at));
}

/** Une forme servie : le hors-sujet est déjà jugé par `judgeGuide`. */
function judgeForm(output: Exclude<Output, { kind: 'out_of_scope' }>, context: JudgeContext): Judged {
  if (output.kind === 'ask') {
    const ask = askOf(output.question, output.choices, context.answers);
    return ask ? judgedReply(ask) : invalid('ask_invalid');
  }
  if (output.kind === 'cancel') return cancelOf(context);
  if (output.kind === 'human') return { reply: { kind: 'human', ...lastIdField(context) }, fields: { result: 'say', code: 'human' } };
  const fault = faultOf(output.say);
  if (fault) return invalid(fault, output.say);
  if (output.kind === 'route') return routeOf(output, context);
  return judgedReply({ kind: 'say', say: output.say, offer: offerFor(output.offer, context.offerPlan), app: appFor(output.app, context.current) }, output.say);
}

/** Le journal de l'aiguillage, repris pour le guide : même tour, même message, autre capacité et autre prompt. */
type Base = Omit<JournalEntry, 'usage' | 'costUsd' | 'latencyMs' | 'result' | 'at'>;

/** Un appel du modèle : sa réponse brute, ou l'échec du fournisseur. `budgetMs` : ce qui reste du délai du tour. */
async function completed(deps: ServiceDeps, turn: GuideTurn, budgetMs?: number): Promise<Completion | ProviderError> {
  try {
    return await deps.model.complete({ ...guideRequest(turn, deps.guideThinking), ...(budgetMs === undefined ? {} : { budgetMs }) });
  } catch (error) {
    if (!(error instanceof ProviderError)) throw error;
    return error;
  }
}

function judgedTurn(completion: Completion, turn: GuideTurn & { plan: Plan }): Judged {
  const account = turn.account;
  const offerPlan = account && account !== 'unknown' ? account.plan : turn.plan;
  return judgeGuide(completion, { offerPlan, current: turn.app, forms: turn.forms, answers: turn.answers, account, lastConversion: turn.lastConversion });
}

/**
 * Les réponses du carnet à relancer : le modèle pose une question (`format` ou `content`) à laquelle le carnet répond,
 * et rien de ce qu'il a compris du tour ne contredit le carnet (consigne 7). Haiku 5.5 pose la question quand même, en
 * marquant souvent la qualification demandée `unknown` et en recopiant l'autre du carnet. Sondes du 2026-11-19, carnet
 * pianoconvert/solo/pdf sans dernière route, « Je veux refaire comme la dernière fois avec un nouveau lien YouTube » :
 * question 6 fois sur 6 (besoins rendus `content: unknown, format: pdf` ou `content: solo, format: unknown`) ; relancé
 * avec les réponses du carnet, route 6 fois sur 6, pour un coût de tour doublé (~0,0015 $). Une demande qui change de
 * besoin (« cette fois avec tout le groupe ») se lit dans le besoin du modèle (`content: band`) : pas de relance, 3 fois
 * sur 3. Rend les réponses du tour complétées du carnet, `null` sans relance.
 */
export function notedAnswers({ reply, need = {} }: Pick<Judged, 'reply' | 'need'>, notes: NotesDigest | null | undefined, given: Answers = {}): Answers | null {
  if (!notes || !reply || reply === 'refuse' || reply.kind !== 'ask') return null;
  const said: Record<string, string | undefined> = { ...need, ...given };
  const contradicted = (['app', ...REQUIRED_QUALIFICATIONS] as const).some((key) => said[key] !== undefined && notes.need[key] !== undefined && said[key] !== notes.need[key]);
  if (contradicted) return null;
  const noted = REQUIRED_QUALIFICATIONS.filter((question) => !given[question] && notes.need[question] !== undefined);
  if (!noted.some((question) => question === reply.question)) return null;
  return { ...given, ...Object.fromEntries(noted.map((question) => [question, notes.need[question]])) };
}

/** Le tour jugé, relancé une fois avec les réponses du carnet s'il le faut ; sans réponse servie au second appel, le premier reste. */
interface Settled {
  judged: Judged;
  completions: Completion[];
  /** Le code de la question que le carnet tranchait, posée au premier appel. */
  retried?: string;
  /** L'échec de la relance : celui du fournisseur, ou `deadline` quand le tour n'a plus le temps d'un essai. */
  retryError?: Failed;
}

/**
 * Le tour entier, compté depuis la demande (`scoreRoute`) : identité, aiguilleur de l'éditeur, seconde identité et guide
 * tiennent en 55 s, comme une relance d'écriture avec l'identité (`WRITE_DEADLINE_MS`) ; les 5 s sous les 60 s du front
 * (`hub/front` `CHOPY_TIMEOUT_MS`) couvrent les écritures Mongo du tour.
 */
export const TURN_DEADLINE_MS = WRITE_DEADLINE_MS + IDENTITY_TIMEOUT_MS;

/** L'échéance du guide : `DEADLINE_MS` après son début, sans dépasser celle du tour. Ses deux appels la partagent. */
export const guideDeadline = (turnStart: number, guideStart: number): number => Math.min(guideStart + DEADLINE_MS, turnStart + TURN_DEADLINE_MS);

/** Un échec d'appel : celui du fournisseur, ou `deadline` quand l'appel n'est pas tenté faute de temps. */
type Failed = Pick<ProviderError, 'detail' | 'requestId'>;
const DEADLINE: Failed = { detail: 'deadline' };

/** Un appel dans l'échéance du guide, ou `deadline` s'il n'aurait plus `MIN_ATTEMPT_MS` : il n'est pas tenté. */
async function inTime(deps: ServiceDeps, turn: GuideTurn, deadline: number): Promise<Completion | Failed> {
  const budgetMs = deadline - deps.clock();
  return budgetMs < MIN_ATTEMPT_MS ? DEADLINE : completed(deps, turn, budgetMs);
}

/**
 * La relance partage l'échéance du guide, comme le rejeu de `alone` (`service.ts`) : sous `MIN_ATTEMPT_MS` restants, la
 * question part sans relance, pour que le tour tienne dans le délai du client (60 s côté front).
 */
async function settled(deps: ServiceDeps, turn: GuideTurn & { plan: Plan }, first: Completion, deadline: number): Promise<Settled> {
  const judged = judgedTurn(first, turn);
  const answers = notedAnswers(judged, turn.notes, turn.answers);
  if (!answers) return { judged, completions: [first] };
  const retried = judged.fields.code;
  const second = await inTime(deps, { ...turn, answers }, deadline);
  if (!('usage' in second)) return { judged, completions: [first], retried, retryError: second };
  const again = judgedTurn(second, { ...turn, answers });
  const served = again.reply !== null && again.reply !== 'refuse';
  return { judged: served ? again : judged, completions: [first, second], retried };
}

/** Ce que le journal garde des appels du tour : l'usage additionné, le coût, la part de la clé de secours, la relance. */
function costFields(deps: ServiceDeps, { completions, retried, retryError }: Settled) {
  const usages = completions.map(({ usage }) => usage);
  const fallback = completions.filter(({ fallbackKey }) => fallbackKey).map(({ usage }) => usage);
  return {
    usage: usages.reduce(addedUsage),
    costUsd: costUsd(deps.modelName, ...usages),
    ...(fallback.length ? { fallbackCostUsd: costUsd(deps.modelName, ...fallback) } : {}),
    ...(retried ? { notesRetry: retried } : {}),
    ...(retryError ? { notesRetryError: retryError.detail, ...(retryError.requestId ? { providerRequestId: retryError.requestId } : {}) } : {}),
  };
}

/**
 * Le guide appelé : sa réponse, `refuse` s'il dit hors sujet, `null` si elle ne part pas, `unavailable` si le fournisseur n'a
 * pas répondu. Une relance par le carnet reste un seul tour au journal (fil Slack, pouces, statistiques), ses deux appels
 * additionnés. `turnStart` : l'instant de la demande (`scoreRoute`), pour l'échéance du tour (`TURN_DEADLINE_MS`).
 */
const guideEntry = (deps: ServiceDeps, base: Base, start: number) => ({ ...base, capability: 'score.guide' as const, promptVersion: GUIDE_PROMPT_VERSION, catalogVersion: 'guide', at: deps.now(), latencyMs: Math.round(deps.clock() - start) });

export async function guide(deps: ServiceDeps, turn: GuideTurn & { plan: Plan }, base: Base, turnStart: number): Promise<GuideReply | 'refuse' | null | 'unavailable'> {
  const start = deps.clock();
  const deadline = guideDeadline(turnStart, start);
  const first = await inTime(deps, turn, deadline);
  if (!('usage' in first)) {
    await deps.journal.record({ ...guideEntry(deps, base, start), usage: null, costUsd: 0, result: 'provider_error', code: first.detail, ...(first.requestId ? { providerRequestId: first.requestId } : {}) });
    return 'unavailable';
  }
  const done = await settled(deps, turn, first, deadline);
  const entry = guideEntry(deps, base, start);
  const { reply, fields, need } = done.judged;
  const costs = costFields(deps, done);
  await Promise.all([deps.journal.record({ ...entry, ...costs, ...fields }), noted(deps, { userId: base.userId, reply, need, notes: turn.notes, at: entry.at })]);
  await spend(deps, costs.costUsd, entry.at);
  return reply;
}
