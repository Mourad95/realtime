import { z } from 'zod';
import { costUsd, ProviderError, type Completion, type ModelRequest } from '../anthropic';
import { CANARY } from '../analysis/prompt';
import { guardCode, guardFault, maskCanary } from '../analysis/guard';
import { ANSWER_MAX, type JournalEntry } from '../journal';
import { spend, type ServiceDeps } from '../pipeline';
import { codedSayFault, sayCode } from '../say';
import type { Plan } from '../store';
import { GUIDE_APPS, GUIDE_PROMPT_VERSION, GUIDE_SCHEMA, guideInstructions, guideTurnText, OFFERS, type GuideApp, type GuideTurn, type Offer } from './guide-prompt';

/**
 * Le guide (route `product` de l'aiguilleur) : une phrase sur le service, l'app à ouvrir et l'offre à proposer. Il ne compte ni au
 * forfait ni comme infraction ; son coût va au plafond du mois. Une phrase rejetée ou un refus du modèle rendent `null` :
 * l'aiguilleur répond alors le refus d'avant, sans infraction. Journal : capacité `score.guide`, sous le `turnId` et le
 * `requestId` de l'aiguillage, horodaté après l'entrée de l'aiguillage. Les pouces sous une réponse du guide (hub/front `chopyAsk.ts`,
 * `guidedOf`) envoient ce `requestId` : `AssistantJournal.vote` note l'entrée la plus récente, celle du guide.
 */

export type GuideReply = { say: string; offer: Offer; app: GuideApp };

/** La consigne vise 600 caractères, la longueur d'Explication (spec 2247 D2) ; le contrôle en laisse 700 : nommer l'app et le mode allonge la réponse. */
export const GUIDE_SAY_MAX = 700;
/** 700 caractères tiennent en moins de 400 jetons dans les langues à idéogrammes ; le JSON autour en ajoute peu. */
export const GUIDE_MAX_TOKENS = 800;

/** `language` n'a qu'un rôle : faire nommer au modèle la langue de la question avant sa phrase (`GUIDE_SCHEMA`) ; rien ne la lit. */
const outputSchema = z.object({ language: z.string(), say: z.string(), offer: z.enum(OFFERS), app: z.enum(GUIDE_APPS) }).strict();

/** Le rang des offres : une offre au rang du forfait courant, ou en dessous, ne se propose pas. */
const RANK: Record<Plan | Offer, number> = { none: 0, free: 0, solo: 1, galaxy: 2, universe: 3 };
export const offerFor = (offer: Offer, plan: Plan): Offer => (RANK[offer] > RANK[plan] ? offer : 'none');

/** L'app où l'utilisateur se trouve déjà ne se propose pas : le bouton « Ouvrir » ne mènerait nulle part. */
export const appFor = (app: GuideApp, current?: string): GuideApp => (app === current ? 'none' : app);

/** Le code du journal : l'offre, puis l'app conseillée après un `+` quand il y en a une (`galaxy+bandconvert`). */
export const guideCode = ({ offer, app }: Pick<GuideReply, 'offer' | 'app'>): string => (app === 'none' ? offer : `${offer}+${app}`);

export function guideRequest(turn: GuideTurn): ModelRequest {
  return {
    instructions: guideInstructions(),
    catalog: '',
    tools: [],
    turn: guideTurnText(turn),
    text: { thinking: { type: 'disabled' }, effort: 'low', maxTokens: GUIDE_MAX_TOKENS, schema: GUIDE_SCHEMA },
  };
}

type Fields = Pick<JournalEntry, 'result'> & Partial<Pick<JournalEntry, 'code' | 'answer'>>;
type Judged = { reply: GuideReply | null; fields: Fields };

const clipped = (text: string) => maskCanary(text, CANARY).slice(0, ANSWER_MAX);

function read(text: string | undefined): z.infer<typeof outputSchema> | null {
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

/** La réponse jugée : ce qui part au front, et ce qu'en garde le journal (canari masqué, même illisible). */
export function judgeGuide(completion: Completion, plan: Plan, current?: string): Judged {
  if (completion.refusal !== undefined) return { reply: null, fields: { result: 'refusal', code: completion.refusal ?? 'none' } };
  const output = read(completion.text);
  if (!output) return { reply: null, fields: { result: 'invalid', ...(completion.text ? { answer: clipped(completion.text) } : {}) } };
  const fault = faultOf(output.say);
  if (fault) return { reply: null, fields: { result: 'invalid', code: fault, answer: clipped(output.say) } };
  const reply = { say: output.say, offer: offerFor(output.offer, plan), app: appFor(output.app, current) };
  return { reply, fields: { result: 'say', code: guideCode(reply), answer: clipped(output.say) } };
}

/** Le journal de l'aiguillage, repris pour le guide : même tour, même message, autre capacité et autre prompt. */
type Base = Omit<JournalEntry, 'usage' | 'costUsd' | 'latencyMs' | 'result' | 'at'>;

/** Le guide appelé : sa réponse, `null` si elle ne part pas, `unavailable` si le fournisseur n'a pas répondu. */
export async function guide(deps: ServiceDeps, turn: GuideTurn & { plan: Plan }, base: Base): Promise<GuideReply | null | 'unavailable'> {
  const start = deps.clock();
  let completion: Completion | ProviderError;
  try {
    completion = await deps.model.complete(guideRequest(turn));
  } catch (error) {
    if (!(error instanceof ProviderError)) throw error;
    completion = error;
  }
  const entry = { ...base, capability: 'score.guide' as const, promptVersion: GUIDE_PROMPT_VERSION, catalogVersion: 'guide', at: deps.now(), latencyMs: Math.round(deps.clock() - start) };
  if (completion instanceof ProviderError) {
    await deps.journal.record({ ...entry, usage: null, costUsd: 0, result: 'provider_error', code: completion.detail, ...(completion.requestId ? { providerRequestId: completion.requestId } : {}) });
    return 'unavailable';
  }
  const { reply, fields } = judgeGuide(completion, turn.plan, turn.app);
  const cost = costUsd(deps.modelName, completion.usage);
  await deps.journal.record({ ...entry, usage: completion.usage, costUsd: cost, ...fields, ...(completion.fallbackKey ? { fallbackCostUsd: cost } : {}) });
  await spend(deps, cost, entry.at);
  return reply;
}
