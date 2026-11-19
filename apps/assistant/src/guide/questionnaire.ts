import { z } from 'zod';
import type { RouteApp, RouteMode, RouteSource } from './context';

/**
 * Le questionnaire du guide (guide 3), conduit par le code et non par le modèle : le résultat voulu, puis ce que
 * l'utilisateur importe, puis ce que contient son audio, puis arrangement ou extraction. Chaque question n'a que des
 * réponses fermées, que le front montre en puces ; la route ne se déduit que de ces réponses, jamais d'une supposition.
 */
export const QUESTIONNAIRE = {
  /** L'instrument de la partition voulue, c'est-à-dire l'app. Piano et guitare d'abord, les plus demandés. */
  target: ['pianoconvert', 'guitarconvert', 'bandconvert', 'drumconvert', 'singconvert', 'bassconvert', 'organconvert', 'violinconvert', 'saxconvert', 'fluteconvert', 'trumpetconvert', 'scoreconvert'],
  /** TikTok passe par l'étape du lien, comme YouTube ; le front le masque quand le compte ne l'accepte pas. */
  source: ['youtube', 'tiktok', 'file', 'record'],
  /** L'instrument voulu est seul dans l'audio, avec d'autres instruments ou voix, ou absent. */
  content: ['alone', 'mixed', 'absent'],
  /** Avec d'autres : tout le morceau arrangé pour l'instrument, ou sa partie fidèle note à note. */
  mode: ['arrangement', 'extraction'],
} as const satisfies Record<string, readonly string[]>;

export type Question = keyof typeof QUESTIONNAIRE;
export const QUESTIONS = Object.keys(QUESTIONNAIRE) as Question[];
export type Choice<Q extends Question = Question> = (typeof QUESTIONNAIRE)[Q][number];
export type Slots = { [Q in Question]?: Choice<Q> };
export type SlotAnswer = { [Q in Question]: { question: Q; choice: Choice<Q> } }[Question];
/** Ce que la demande dit d'une question : une valeur, rien (`unknown`), ou le rejet d'une valeur sans en donner d'autre (`reset`). */
export type Said = { [Q in Question]?: Choice<Q> | 'unknown' | 'reset' };

export type QuestionnaireRoute = { app: RouteApp; source: RouteSource; mode: RouteMode };
export type Step = { kind: 'ask'; question: Question; choices: readonly Choice[] } | { kind: 'route'; route: QuestionnaireRoute };

export const isSlotChoice = <Q extends Question>(question: Q, choice: unknown): choice is Choice<Q> => (QUESTIONNAIRE[question] as readonly unknown[]).includes(choice);
const isQuestion = (value: unknown): value is Question => typeof value === 'string' && (QUESTIONS as string[]).includes(value);

/** Les réponses qu'une question propose, selon ce qui est déjà connu : la batterie n'est jamais absente d'un audio à transcrire. */
export function choicesOf(question: Question, slots: Slots): readonly Choice[] {
  if (question === 'content' && slots.target === 'drumconvert') return ['alone', 'mixed'];
  return QUESTIONNAIRE[question];
}

const routeSource = (source: Choice<'source'>): RouteSource => (source === 'tiktok' ? 'youtube' : source);
const route = (app: RouteApp, source: RouteSource, mode: RouteMode): Step => ({ kind: 'route', route: { app, source, mode } });
const ask = (question: Question, slots: Slots): Step => ({ kind: 'ask', question, choices: choicesOf(question, slots) });

/** Le mode qu'impose un contenu, ou `undefined` quand il faut le demander. */
function modeOf(app: RouteApp, content: Choice<'content'>): RouteMode | undefined {
  if (content === 'alone') return 'transcription';
  if (content === 'absent') return 'arrangement';
  return app === 'drumconvert' ? 'extraction' : undefined;
}

/** La prochaine question, dans l'ordre strict, ou la route quand tout est connu. */
export function nextStep(slots: Slots): Step {
  const app = slots.target;
  if (!app) return ask('target', slots);
  if (app === 'scoreconvert') return route(app, 'file', 'transcription');
  if (!slots.source) return ask('source', slots);
  const source = routeSource(slots.source);
  if (app === 'bandconvert') return route(app, source, 'transcription');
  if (!slots.content || !choicesOf('content', slots).includes(slots.content)) return ask('content', slots);
  const mode = modeOf(app, slots.content) ?? slots.mode;
  return mode ? route(app, source, mode) : ask('mode', slots);
}

/** Les questions dont la réponse dépend d'une autre : changer l'instrument rend caducs le contenu et le mode. */
const DEPENDENTS: Partial<Record<Question, readonly Question[]>> = { target: ['content', 'mode'], content: ['mode'] };
/**
 * Une première réponse garde ce qui a été dit avant elle, sauf le contenu dit avant l'instrument : « plusieurs
 * instruments » ne dit pas si l'instrument choisi ensuite y joue, la question se repose. Le mode, lui, ne dépend pas de
 * l'instrument et reste.
 */
const FIRST_DEPENDENTS: Partial<Record<Question, readonly Question[]>> = { target: ['content'] };

function apply(slots: Slots, question: Question, value: Choice | 'reset'): Slots {
  if (slots[question] === value) return slots;
  const next: Slots = { ...slots };
  const stale = slots[question] === undefined ? FIRST_DEPENDENTS : DEPENDENTS;
  for (const dependent of stale[question] ?? []) delete next[dependent];
  if (value === 'reset') delete next[question];
  else (next as Record<Question, Choice>)[question] = value;
  return next;
}

/** Les réponses déjà données, puis ce que dit la demande, puis la puce cliquée : chacun l'emporte sur le précédent. */
export function mergeSlots(answers: Slots | undefined, said?: Said, answer?: SlotAnswer): Slots {
  let slots: Slots = { ...answers };
  for (const question of QUESTIONS) {
    const value = said?.[question];
    if (value && value !== 'unknown') slots = apply(slots, question, value);
  }
  return withoutForcedMode(answer ? apply(slots, answer.question, answer.choice) : slots);
}

/** Un mode que le contenu impose (seul, absent, batterie avec d'autres) n'est pas une réponse : il ne reste pas dans les réponses. */
function withoutForcedMode(slots: Slots): Slots {
  if (!slots.mode || !slots.target || !slots.content || !modeOf(slots.target, slots.content)) return slots;
  const rest: Slots = { ...slots };
  delete rest.mode;
  return rest;
}

const record = z.record(z.string(), z.unknown());

/** Les réponses que le front renvoie : seules les valeurs du vocabulaire fermé restent. */
export const slotsSchema = z.unknown().transform((raw): Slots | undefined => {
  const parsed = record.safeParse(raw);
  if (!parsed.success) return undefined;
  const found = Object.fromEntries(QUESTIONS.flatMap((question) => (isSlotChoice(question, parsed.data[question]) ? [[question, parsed.data[question]]] : [])));
  return Object.keys(found).length ? (found as Slots) : undefined;
});

/** La puce cliquée : une question et un choix du vocabulaire fermé, sinon absente. */
export const slotAnswerSchema = z.unknown().transform((raw): SlotAnswer | undefined => {
  const parsed = record.safeParse(raw);
  if (!parsed.success) return undefined;
  const { question, choice } = parsed.data;
  return isQuestion(question) && isSlotChoice(question, choice) ? ({ question, choice } as SlotAnswer) : undefined;
});
