import { z } from 'zod';
import { costUsd, DEADLINE_MS, MIN_ATTEMPT_MS, ProviderError, WRITE_DEADLINE_MS, type Completion, type ModelRequest } from '../anthropic';
import { CANARY } from '../analysis/prompt';
import { guardCode, guardFault, maskCanary } from '../analysis/guard';
import { ANSWER_MAX, type JournalEntry } from '../journal';
import { isEmptyNote, type Need, type NoteWrite, type NotesDigest } from '../notes';
import { spend, traced, type ServiceDeps } from '../pipeline';
import { codedSayFault, sayCode } from '../say';
import type { Plan } from '../store';
import { IDENTITY_TIMEOUT_MS, type ConversionDigest, type GuideAccount } from '../identity';
import { ROUTE_APPS } from './context';
import { mergeSlots, nextStep, QUESTIONNAIRE, QUESTIONS, type Choice, type Question, type QuestionnaireRoute, type Said, type SlotAnswer, type Slots } from './questionnaire';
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

/** La route que le front suit : l'app, la source et le mode, déduits du questionnaire (`questionnaire.ts`). */
export type GuideRoute = QuestionnaireRoute;

/**
 * Ce que le guide rend au front (`guide` de la réponse de l'aiguilleur). `say` reste lisible tel quel par un front d'avant
 * les nouvelles formes ; `ask` et `route` viennent du questionnaire, jamais du modèle, et portent les réponses connues
 * (`slots`), que le front renvoie au tour suivant ; `cancel` et `human` ne portent aucun texte du modèle.
 */
type GuideForm =
  | { kind: 'say'; say: string; offer: Offer; app: GuideApp }
  | { kind: 'ask'; question: Question; choices: readonly Choice[]; slots: Slots }
  | { kind: 'route'; route: GuideRoute; slots: Slots }
  | { kind: 'cancel'; periodEnd: string | null; pauseEligible: boolean; billedBy: GuideAccount['billedBy']; interval: GuideAccount['interval'] }
  | { kind: 'human'; lastConversionId?: string };

/**
 * Les langues du HUB : les colonnes du CMS, comme `hub/front` `src/types/languages.ts`. `zh` est le chinois simplifié,
 * `zh-Hant` le traditionnel.
 */
export const HUB_LANGS = ['fr', 'en', 'es', 'de', 'it', 'pt', 'ja', 'ko', 'zh', 'nl', 'ru', 'id', 'hi', 'ar', 'pl', 'tr', 'he', 'vi', 'zh-Hant'] as const;
export type HubLang = (typeof HUB_LANGS)[number];

/**
 * Chaque forme porte `lang`, la langue de la demande quand le modèle l'a nommée et que le HUB la sert : le front y affiche
 * ses textes fixes (puces, boutons, `human`, `cancel`), même quand elle diffère de l'écran. Une puce cliquée (`answered`),
 * sans modèle, n'en porte pas : le front garde la langue du tour d'avant.
 */
export type GuideReply = GuideForm & { lang?: HubLang };

/** L'étape du questionnaire pour ces réponses : la prochaine question, ou la route quand tout est connu. */
export const stepReply = (slots: Slots): Extract<GuideReply, { kind: 'ask' | 'route' }> => ({ ...nextStep(slots), slots });

const text = z.string();
const replySchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('say'), say: text, offer: z.enum(OFFERS), app: z.enum(GUIDE_APPS) }).strict(),
  z.object({ kind: z.literal('guide') }).strict(),
  z.object({ kind: z.literal('cancel') }).strict(),
  z.object({ kind: z.literal('human') }).strict(),
  z.object({ kind: z.literal('out_of_scope') }).strict(),
]);
/** Une valeur dite : un choix du questionnaire, `unknown` ou `reset` ; une valeur illisible se perd, jamais la réponse. */
const saidValue = (values: readonly string[]) => z.enum(['unknown', 'reset', ...values]).optional().catch(undefined);
const saidSchema = z
  .object(Object.fromEntries(QUESTIONS.map((question) => [question, saidValue(QUESTIONNAIRE[question])])) as Record<Question, ReturnType<typeof saidValue>>)
  .optional()
  .catch(undefined);
/** Le besoin dit : un besoin illisible se perd, jamais la réponse qu'il accompagne. */
const needSchema = z
  .object({ instrument_app: z.enum([...ROUTE_APPS, 'unknown']) })
  .strict()
  .optional()
  .catch(undefined);
/** La langue nommée : une valeur illisible se perd, jamais la réponse. */
const languageSchema = z.string().optional().catch(undefined);
const outputSchema = z.object({ language: languageSchema, said: saidSchema, reply: replySchema, need: needSchema }).strict();
type Output = z.infer<typeof replySchema>;
type RawNeed = z.infer<typeof needSchema> | undefined;

/** Le rang des offres : une offre au rang du forfait courant, ou en dessous, ne se propose pas. Un compte PianoGo seul n'a aucun forfait de conversion. */
const RANK: Record<Plan | Offer | 'pianogo', number> = { none: 0, free: 0, pianogo: 0, solo: 1, galaxy: 2, universe: 3 };
export const offerFor = (offer: Offer, plan: Plan | 'pianogo'): Offer => (RANK[offer] > RANK[plan] ? offer : 'none');

/** L'app où l'utilisateur se trouve déjà ne se propose pas : le bouton « Ouvrir » ne mènerait nulle part. */
export const appFor = (app: GuideApp, current?: string): GuideApp => (app === current ? 'none' : app);

/** Les langues par leur nom anglais, tel que le modèle les nomme (`language`). */
const LANG_NAMES: Record<string, HubLang> = {
  french: 'fr', english: 'en', spanish: 'es', german: 'de', italian: 'it', portuguese: 'pt', japanese: 'ja', korean: 'ko', dutch: 'nl',
  russian: 'ru', indonesian: 'id', hindi: 'hi', arabic: 'ar', polish: 'pl', turkish: 'tr', hebrew: 'he', vietnamese: 'vi',
};

/**
 * Le code du HUB de la langue nommée, ou `undefined` quand le HUB ne la sert pas. Le chinois sans précision suit l'écran :
 * un écran en chinois traditionnel le garde.
 */
export function langOf(name: string | undefined, screen?: string): HubLang | undefined {
  const words: string[] = name?.toLowerCase().match(/[a-z]+/g) ?? [];
  if (words.includes('chinese') || words.includes('mandarin')) {
    if (words.includes('traditional')) return 'zh-Hant';
    return screen === 'zh-Hant' && !words.includes('simplified') ? 'zh-Hant' : 'zh';
  }
  return words.map((word) => LANG_NAMES[word]).find((lang) => lang !== undefined);
}

/** Le code du journal d'une réponse simple : l'offre, puis l'app conseillée après un `+` quand il y en a une (`galaxy+bandconvert`). */
export const guideCode = ({ offer, app }: Pick<Extract<GuideReply, { kind: 'say' }>, 'offer' | 'app'>): string => (app === 'none' ? offer : `${offer}+${app}`);

/** Les réponses connues, dans l'ordre du questionnaire : `pianoconvert/youtube/mixed`. */
const knownOf = (slots: Slots): string => QUESTIONS.flatMap((question) => slots[question] ?? []).join('/');

/** Le code du journal de chaque forme : `ask:mode@pianoconvert/youtube/mixed`, `route:pianoconvert/arrangement/youtube`, `cancel`, `human`. */
export function codeOf(reply: GuideReply): string {
  switch (reply.kind) {
    case 'say':
      return guideCode(reply);
    case 'ask': {
      const known = knownOf(reply.slots);
      return `ask:${reply.question}${known ? `@${known}` : ''}`;
    }
    case 'route':
      return `route:${reply.route.app}/${reply.route.mode}/${reply.route.source}`;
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

/**
 * Ce que le jugement sait du tour : le forfait des offres, l'app courante, les formes servies (`cancel`, `human`), le
 * questionnaire servi (guide 3) et ses réponses déjà données, le compte.
 */
export interface JudgeContext {
  offerPlan: Plan | 'pianogo';
  current?: string;
  forms?: boolean;
  questionnaire?: boolean;
  answers?: Slots;
  account?: GuideAccount | 'unknown';
  lastConversion?: ConversionDigest | null | 'unknown';
  /** La langue de l'écran (`lang` de la demande), pour le chinois sans précision. */
  screen?: string;
}

const clipped = (text: string) => maskCanary(text, CANARY).slice(0, ANSWER_MAX);

function read(text: string | undefined): { language?: string; said?: Said; reply: Output; need?: RawNeed } | null {
  if (text === undefined) return null;
  try {
    const parsed = outputSchema.safeParse(JSON.parse(text));
    return parsed.success ? { ...parsed.data, said: parsed.data.said as Said | undefined } : null;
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

/** Le code fixe de l'annulation : les faits du compte, sans phrase du modèle. Sans compte lisible, c'est le mail à l'équipe. */
function cancelOf(context: JudgeContext): Judged {
  const { account } = context;
  if (!account || account === 'unknown') return { reply: { kind: 'human', ...lastIdField(context) }, fields: { result: 'say', code: 'human:no_account' } };
  return judgedReply({ kind: 'cancel', periodEnd: account.periodEnd, pauseEligible: account.pauseEligible, billedBy: account.billedBy, interval: account.interval });
}

const lastIdOf = ({ lastConversion }: JudgeContext): string | undefined => (lastConversion && lastConversion !== 'unknown' ? lastConversion.id : undefined);
const lastIdField = (context: JudgeContext) => (lastIdOf(context) ? { lastConversionId: lastIdOf(context) } : {});

/**
 * L'instrument à garder au carnet : celui que le questionnaire retient, sinon celui que le modèle relève. Une valeur fermée
 * seulement ; `undefined` quand rien n'est dit.
 */
export function needOf(raw: RawNeed, reply: GuideReply): Need | undefined {
  const target = reply.kind === 'ask' || reply.kind === 'route' ? reply.slots.target : undefined;
  const said = raw?.instrument_app;
  const app = target ?? (said && said !== 'unknown' ? said : undefined);
  return app ? { app } : undefined;
}

/** La réponse jugée : ce qui part au front, et ce qu'en garde le journal (canari masqué, même illisible). */
export function judgeGuide(completion: Completion, context: JudgeContext): Judged {
  if (completion.refusal !== undefined) return { reply: null, fields: { result: 'refusal', code: completion.refusal ?? 'none' } };
  const parsed = read(completion.text);
  if (!parsed) return { reply: null, fields: { result: 'invalid', ...(completion.text ? { answer: clipped(completion.text) } : {}) } };
  const output = parsed.reply;
  if (output.kind === 'out_of_scope') return { reply: 'refuse', fields: { result: 'refuse', code: 'out_of_scope' } };
  if (context.forms === false && output.kind !== 'say') return invalid('form_not_served');
  return withLang(withNeed(judgeForm(output, parsed.said, context), parsed.need), langOf(parsed.language, context.screen));
}

function withLang(judged: Judged, lang: HubLang | undefined): Judged {
  return lang && judged.reply && judged.reply !== 'refuse' ? { ...judged, reply: { ...judged.reply, lang } } : judged;
}

function withNeed(judged: Judged, raw: RawNeed): Judged {
  const need = judged.reply && judged.reply !== 'refuse' ? needOf(raw, judged.reply) : undefined;
  return need ? { ...judged, need } : judged;
}

/**
 * Ce que le tour apporte au carnet : l'instrument qui diffère du carnet lu, la route suivie, l'offre proposée. Un
 * instrument que le tour ne fait que répéter n'est pas réécrit.
 */
export function noteOf(reply: GuideReply, need: Need = {}, notes?: NotesDigest | null): NoteWrite {
  const fresh = need.app && notes?.need.app !== need.app ? { app: need.app } : {};
  const { route } = reply.kind === 'route' ? reply : { route: undefined };
  return {
    need: fresh,
    ...(route ? { route: { app: route.app, mode: route.mode } } : {}),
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

/**
 * Une forme servie : le hors-sujet est déjà jugé par `judgeGuide`. `guide` lance ou poursuit le questionnaire : le code
 * fusionne ce que la demande dit (`said`) aux réponses déjà données, puis pose la question suivante ou rend la route.
 */
/** La demande rejette une réponse déjà donnée (« comment sais-tu que c'est la guitare ? ») : le questionnaire change. */
const contests = (said: Said | undefined, answers: Slots | undefined): boolean => QUESTIONS.some((question) => said?.[question] === 'reset' && answers?.[question] !== undefined);

const told = (value: string | undefined): boolean => value !== undefined && value !== 'unknown' && value !== 'reset';

/**
 * La demande dit l'instrument et l'import : c'est une conversion à lancer, que le questionnaire conduit même quand le
 * modèle a répondu d'une phrase. Sauf l'instrument d'une autre app sur un forfait Solo : l'offre Galaxy reste la réponse.
 */
function describes(said: Said | undefined, account: JudgeContext['account']): boolean {
  if (!told(said?.target) || !told(said?.source)) return false;
  return !(account && account !== 'unknown' && account.plan === 'solo' && account.soloApp !== said?.target);
}

/** La route des réponses, ou `undefined` quand une question reste à poser. */
const routeOf = (slots: Slots): QuestionnaireRoute | undefined => {
  const step = nextStep(slots);
  return step.kind === 'route' ? step.route : undefined;
};

/**
 * Le questionnaire est déjà au bout (la route est rendue) et la demande mène à la même route : la redonner bouclerait, la
 * carte revenant à chaque question posée après elle (recette préprod du 2026-11-19, « comment faire le reste ? j'ai payé »).
 * Une valeur nouvelle pour une question que la route ne pose pas (le mode qu'impose le contenu, le contenu sur BandConvert,
 * la source sur ScoreConvert) n'y change rien. Une réponse donnée que la demande remplace ou rejette relance le questionnaire,
 * même à route égale (TikTok au lieu de YouTube, audio sans l'instrument au lieu d'un arrangement) : les réponses suivent.
 */
function repeats(said: Said | undefined, answers: Slots | undefined): boolean {
  const current = answers && routeOf(answers);
  if (!current) return false;
  const merged = mergeSlots(answers, said);
  if (!QUESTIONS.every((question) => merged[question] === answers[question] || !reads(answers, question))) return false;
  const next = routeOf(merged);
  return next !== undefined && sameRoute(next, current);
}

/** La route des réponses lit cette question : sans sa réponse, le questionnaire la reposerait. */
function reads(answers: Slots, question: Question): boolean {
  const rest: Slots = { ...answers };
  delete rest[question];
  return routeOf(rest) === undefined;
}

const sameRoute = (a: QuestionnaireRoute, b: QuestionnaireRoute): boolean => a.app === b.app && a.source === b.source && a.mode === b.mode;

/** Le code du journal d'une route redonnée telle quelle : `guide` redemande alors une réponse simple. */
export const ROUTE_REPEATED = 'route_repeated';

/** Le questionnaire servi : la question suivante ou la route, une route redonnée refusée ; `undefined` laisse la forme dite. */
function questionnaireOf(kind: Output['kind'], said: Said | undefined, context: JudgeContext): Judged | undefined {
  const { answers } = context;
  // `repeats` ne se calcule que là où il décide, une seule fois : `guide` court-circuite la seconde lecture.
  if (kind === 'guide' && repeats(said, answers)) return invalid(ROUTE_REPEATED);
  const leads = kind === 'guide' || contests(said, answers) || (describes(said, context.account) && !repeats(said, answers));
  return kind !== 'cancel' && kind !== 'human' && leads ? judgedReply(stepReply(mergeSlots(answers, said))) : undefined;
}

function judgeForm(output: Exclude<Output, { kind: 'out_of_scope' }>, said: Said | undefined, context: JudgeContext): Judged {
  const step = context.questionnaire ? questionnaireOf(output.kind, said, context) : undefined;
  if (step) return step;
  if (output.kind === 'guide') return invalid('form_not_served');
  if (output.kind === 'cancel') return cancelOf(context);
  if (output.kind === 'human') return { reply: { kind: 'human', ...lastIdField(context) }, fields: { result: 'say', code: 'human' } };
  const fault = faultOf(output.say);
  if (fault) return invalid(fault, output.say);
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
  return judgeGuide(completion, { offerPlan, current: turn.app, forms: turn.forms, questionnaire: turn.questionnaire, answers: turn.answers, account, lastConversion: turn.lastConversion, screen: turn.lang });
}

/**
 * Le tour entier, compté depuis la demande (`scoreRoute`) : identité, aiguilleur de l'éditeur, seconde identité et guide
 * tiennent en 55 s, comme une relance d'écriture avec l'identité (`WRITE_DEADLINE_MS`) ; les 5 s sous les 60 s du front
 * (`hub/front` `CHOPY_TIMEOUT_MS`) couvrent les écritures Mongo du tour.
 */
export const TURN_DEADLINE_MS = WRITE_DEADLINE_MS + IDENTITY_TIMEOUT_MS;

/** L'échéance du guide : `DEADLINE_MS` après son début, sans dépasser celle du tour. */
export const guideDeadline = (turnStart: number, guideStart: number): number => Math.min(guideStart + DEADLINE_MS, turnStart + TURN_DEADLINE_MS);

/** Un échec d'appel : celui du fournisseur, ou `deadline` quand l'appel n'est pas tenté faute de temps. */
type Failed = Pick<ProviderError, 'detail' | 'requestId'>;
const DEADLINE: Failed = { detail: 'deadline' };

/** Un appel dans l'échéance du guide, ou `deadline` s'il n'aurait plus `MIN_ATTEMPT_MS` : il n'est pas tenté. */
async function inTime(deps: ServiceDeps, turn: GuideTurn, deadline: number): Promise<Completion | Failed> {
  const budgetMs = deadline - deps.clock();
  return budgetMs < MIN_ATTEMPT_MS ? DEADLINE : completed(deps, turn, budgetMs);
}

/** Ce que le journal garde de l'appel : l'usage, le coût, et ce coût encore quand la clé de secours l'a payé. */
function costFields(deps: ServiceDeps, completion: Completion) {
  const cost = costUsd(deps.modelName, completion.usage);
  return { usage: completion.usage, costUsd: cost, ...(completion.fallbackKey ? { fallbackCostUsd: cost } : {}) };
}

const guideEntry = (deps: ServiceDeps, base: Base, start: number) => ({ ...base, capability: 'score.guide' as const, promptVersion: GUIDE_PROMPT_VERSION, catalogVersion: 'guide', at: deps.now(), latencyMs: Math.round(deps.clock() - start) });

/**
 * Le guide appelé : sa réponse, `refuse` s'il dit hors sujet, `null` si elle ne part pas, `unavailable` si le fournisseur n'a
 * pas répondu. `turnStart` : l'instant de la demande (`scoreRoute`), pour l'échéance du tour (`TURN_DEADLINE_MS`).
 */
export async function guide(deps: ServiceDeps, turn: GuideTurn & { plan: Plan }, base: Base, turnStart: number): Promise<GuideReply | 'refuse' | null | 'unavailable'> {
  const first = await guideCall(deps, turn, base, turnStart);
  if (first !== ROUTE_REPEATED) return first;
  // La route est déjà donnée et la demande n'y change rien : un second appel, sans la forme guide, y répond d'une phrase.
  const second = await guideCall(deps, { ...turn, questionnaire: false }, base, turnStart);
  return second === ROUTE_REPEATED ? null : second;
}

async function guideCall(deps: ServiceDeps, turn: GuideTurn & { plan: Plan }, base: Base, turnStart: number): Promise<GuideReply | 'refuse' | null | 'unavailable' | typeof ROUTE_REPEATED> {
  const start = deps.clock();
  const completion = await inTime(deps, turn, guideDeadline(turnStart, start));
  if (!('usage' in completion)) {
    await deps.journal.record({ ...guideEntry(deps, base, start), usage: null, costUsd: 0, result: 'provider_error', code: completion.detail, ...(completion.requestId ? { providerRequestId: completion.requestId } : {}) });
    return 'unavailable';
  }
  const entry = guideEntry(deps, base, start);
  const { reply, fields, need } = judgedTurn(completion, turn);
  const costs = costFields(deps, completion);
  await Promise.all([deps.journal.record({ ...entry, ...costs, ...fields }), noted(deps, { userId: base.userId, reply, need, notes: turn.notes, at: entry.at })]);
  await spend(deps, costs.costUsd, entry.at);
  return fields.code === ROUTE_REPEATED ? ROUTE_REPEATED : reply;
}

/**
 * Une puce du questionnaire cliquée : le code seul répond, sans appel au modèle ni coût. Le tour reste au journal (fil
 * Slack, pouces, statistiques) et au carnet, comme une réponse du modèle. Seule la puce de l'instrument change le
 * besoin noté ; les autres n'écrivent au carnet que la route qu'elles rendent.
 */
export async function answered(deps: ServiceDeps, base: Base, answers: Slots | undefined, answer: SlotAnswer): Promise<GuideReply> {
  const start = deps.clock();
  const reply = stepReply(mergeSlots(answers, undefined, answer));
  const entry = guideEntry(deps, base, start);
  await Promise.all([deps.journal.record({ ...entry, usage: null, costUsd: 0, result: 'say', code: codeOf(reply) }), noted(deps, { userId: base.userId, reply, need: answer.question === 'target' ? needOf(undefined, reply) : undefined, at: entry.at })]);
  return reply;
}
