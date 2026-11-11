import { z } from 'zod';
import { costUsd, ProviderError, type Completion } from '../anthropic';
import { ANSWER_MAX, rollShapeOf, shapeOf, type JournalEntry } from '../journal';
import { fail, run, type Admitted, type Answered, type EntryBase, type Failure, type Outcome, type Profile, type ServiceDeps, type Turn } from '../pipeline';
import { REQUEST_MAX } from '../prompt';
import { SAY_MAX, sayFault } from '../say';
import { analysisContextSchema, rollAnalysisContextSchema, type AnalysisContext, type RollAnalysisContext } from './analysis-context';
import { guardCode, guardFault, maskCanary } from './guard';
import { looseCommands, memorySchema } from '../memory-schema';
import { ANALYSIS_PROMPT_VERSIONS, ANALYSIS_SCHEMA, ANALYSIS_SCHEMA_AFTER_EDIT, analysisCatalog, analysisInstructions, analysisTurn, CANARY } from './prompt';

/**
 * Le profil Analyse (spec 2026-11-10-chopy-analyse-musicale §4.1, D2, D5, D9) : une question sur la partition ou le
 * roll, une réponse écrite (`say`) et les mesures qu'elle cite (`bars`). Aucun outil : le modèle répond en sortie
 * structurée (`ANALYSIS_SCHEMA`), relue ici par zod. La place du forfait se garde dès que la réponse part
 * (`settleOn: 'reply'`) ; refus, question en retour et renvoi vers Modifier la rendent.
 */

/** En points de code, comme l'Édition (`service.ts`) : la borne de longueur ne coupe pas un emoji en deux. */
const fits = (text: string) => Array.from(text).length <= REQUEST_MAX;
const question = () => z.string().trim().min(1).max(2 * REQUEST_MAX).refine(fits);

const common = {
  requestId: z.uuid(),
  /** Le tour aiguillé (`POST /assistant/route`) ; sans aiguillage, le front en tire un. */
  turnId: z.uuid(),
  question: question(),
  /** La mémoire commune (`memory-schema.ts`) : les réponses et les modifications de Chopy, que l'Analyse résume. */
  history: memorySchema(looseCommands).optional(),
  conversationId: z.uuid().optional(),
  lang: z.string().regex(/^[a-z]{2}(-[A-Za-z]{2,4})?$/).optional(),
  app: z.string().regex(/^[a-z0-9-]{1,32}$/).optional(),
  /** Envoyé par la puce « Et ma question » après une modification (profil `both`) : la modification est déjà faite. */
  afterEdit: z.literal(true).optional(),
};

export const analyzeBodySchema = z.discriminatedUnion('surface', [
  z.object({ surface: z.literal('score'), context: analysisContextSchema, ...common }),
  z.object({ surface: z.literal('roll'), context: rollAnalysisContextSchema, ...common }),
]);
export type AnalyzeBody = z.infer<typeof analyzeBodySchema>;

export type ScoreAnalyzeReply =
  | { say: string; bars: number[] }
  | { refuse: 'out_of_scope' | 'not_understood' }
  | { clarify: 'which_part' | 'other' }
  | { reroute: 'edit' };

/** La lecture de la sortie structurée : le format garantit la forme, zod les bornes que le format n'accepte pas. */
const replySchema = z.object({
  reply: z.union([
    z.object({ say: z.string(), bars: z.array(z.int()).max(200) }).strict(),
    z.object({ refuse: z.enum(['out_of_scope', 'not_understood']) }).strict(),
    z.object({ clarify: z.enum(['which_part', 'other']) }).strict(),
    z.object({ reroute: z.literal('edit') }).strict(),
  ]),
});

/** Longueur de réponse de l'Analyse : le raisonnement adaptatif et une réponse de 1 200 caractères y tiennent. */
export const ANALYSIS_MAX_TOKENS = 8000;

const UNCLEAR = { refuse: 'not_understood' } as const;

function parse(raw: unknown): Failure | { body: AnalyzeBody } {
  const parsed = analyzeBodySchema.safeParse(raw);
  return parsed.success ? { body: parsed.data } : fail(400, 'invalid_body');
}

/** Retire les champs absents : le journal n'écrit pas de clé vide. */
const given = <T extends Record<string, unknown>>(fields: T): Partial<T> => Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined)) as Partial<T>;

function entryOf(deps: ServiceDeps, { identity, body, now }: Turn<AnalyzeBody>): EntryBase {
  const { requestId, turnId, conversationId, lang, app, history, afterEdit } = body;
  return {
    at: now,
    userId: identity.userId,
    requestId,
    history: history?.length ?? 0,
    plan: identity.plan,
    catalogVersion: 'analysis',
    model: deps.modelName,
    shape: body.surface === 'roll' ? rollShapeOf(body.context) : shapeOf(body.context),
    request: body.question,
    ...given({ turnId, conversationId, lang, app, afterEdit }),
  };
}

/** Le dernier numéro de mesure du morceau : les `bars` au-delà ne pointent sur rien. */
const lastBar = (body: AnalyzeBody) => (body.surface === 'roll' ? body.context.bars : body.context.measureCount);

/** Les mesures citées, dans l'ordre, sans doublon ni numéro hors du morceau. */
const barsIn = (bars: readonly number[], last: number) => [...new Set(bars)].filter((bar) => bar >= 1 && bar <= last);

function request(body: AnalyzeBody) {
  const catalog = body.surface === 'roll' ? analysisCatalog('roll', body.context as RollAnalysisContext) : analysisCatalog('score', body.context as AnalysisContext);
  return {
    instructions: analysisInstructions(body.surface),
    catalog,
    tools: [],
    turn: analysisTurn({ question: body.question, history: body.history, lang: body.lang, afterEdit: body.afterEdit }),
    text: { thinking: { type: 'adaptive', display: 'summarized' }, effort: 'medium', maxTokens: ANALYSIS_MAX_TOKENS, schema: body.afterEdit ? ANALYSIS_SCHEMA_AFTER_EDIT : ANALYSIS_SCHEMA },
  } as const;
}

type Judged = { reply: ScoreAnalyzeReply; fields: Pick<JournalEntry, 'result'> & Partial<Pick<JournalEntry, 'code' | 'answer'>> };

const clipped = (text: string) => text.slice(0, ANSWER_MAX);

function read(text: string | undefined): z.infer<typeof replySchema>['reply'] | null {
  if (text === undefined) return null;
  try {
    const parsed = replySchema.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data.reply : null;
  } catch {
    return null;
  }
}

/**
 * Une phrase qui passe le contrôle commun (`sayFault`) passe encore la garde de l'Analyse (D9) : fuite des consignes ou
 * d'un secret. Le canari se cherche avant le contrôle commun, qui journalise sans masque la phrase qu'il rejette
 * (`pipeline.heard`). Le texte rejeté va au journal et au fil Slack, le canari masqué : il ne sort pas des consignes.
 */
function spoken(say: string, bars: readonly number[], last: number): Judged {
  const guard = guardFault(say, CANARY);
  const fault = guard === 'canary' || !sayFault(say, SAY_MAX) ? guard : null;
  if (fault) return { reply: UNCLEAR, fields: { result: 'invalid', code: guardCode(fault), answer: clipped(maskCanary(say, CANARY)) } };
  return { reply: { say, bars: barsIn(bars, last) }, fields: { result: 'say', answer: clipped(say) } };
}

/** La réponse du modèle, jugée : ce qui part au front, et ce qu'en garde le journal (canari masqué, même illisible). */
export function judgeAnalysis(completion: Completion, body: AnalyzeBody): Judged {
  if (completion.refusal !== undefined) return { reply: UNCLEAR, fields: { result: 'refusal', code: completion.refusal ?? 'none' } };
  const reply = read(completion.text);
  if (!reply) return { reply: UNCLEAR, fields: { result: 'invalid', ...(completion.text ? { answer: clipped(maskCanary(completion.text, CANARY)) } : {}) } };
  if ('say' in reply) return spoken(reply.say, reply.bars, lastBar(body));
  if ('refuse' in reply) return { reply, fields: { result: 'refuse', code: reply.refuse } };
  if ('clarify' in reply) return { reply, fields: { result: 'clarify', code: reply.clarify } };
  return { reply, fields: { result: 'reroute', code: reply.reroute } };
}

async function answerAnalysis(deps: ServiceDeps, admitted: Admitted<AnalyzeBody>, start: number): Promise<Answered<ScoreAnalyzeReply>> {
  let completion: Completion | ProviderError;
  try {
    completion = await deps.model.complete(request(admitted.body));
  } catch (error) {
    if (!(error instanceof ProviderError)) throw error;
    completion = error;
  }
  const base = { ...entryOf(deps, admitted), at: deps.now(), latencyMs: Math.round(deps.clock() - start) };
  if (completion instanceof ProviderError) {
    const entry: JournalEntry = { ...base, usage: null, costUsd: 0, result: 'provider_error', code: completion.detail, ...(completion.requestId ? { providerRequestId: completion.requestId } : {}) };
    return { outcome: fail(503, 'assistant_unavailable'), entry, costUsd: null, offense: false };
  }
  const { reply, fields } = judgeAnalysis(completion, admitted.body);
  const cost = costUsd(deps.modelName, completion.usage);
  const entry: JournalEntry = { ...base, usage: completion.usage, costUsd: cost, ...fields, ...(completion.fallbackKey ? { fallbackCostUsd: cost } : {}) };
  const offense = 'refuse' in reply && reply.refuse === 'out_of_scope';
  return { outcome: { status: 200, body: { ...reply, quota: admitted.quota } }, entry, costUsd: cost, offense };
}

export const ANALYZE: Profile<AnalyzeBody, ScoreAnalyzeReply> = {
  capability: 'score.analyze',
  settleOn: 'reply',
  says: { max: SAY_MAX, unclear: UNCLEAR },
  promptVersion: (body) => ANALYSIS_PROMPT_VERSIONS[body.surface],
  parse,
  counted: ({ requestId, question: asked }) => ({ requestId, request: asked }),
  turnOf: (body) => body.turnId,
  entryOf,
  delivers: (reply) => 'say' in reply,
  complete: answerAnalysis,
};

export const scoreAnalyze = (deps: ServiceDeps, raw: unknown, cookie: string | undefined): Promise<Outcome<ScoreAnalyzeReply>> => run(deps, ANALYZE, raw, cookie);
