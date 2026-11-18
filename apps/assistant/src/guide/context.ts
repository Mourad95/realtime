import { z } from 'zod';

/**
 * Le contexte que le front donne au guide (spec 2026-11-18-chopy-guide-hub) : où est l'utilisateur, le lien qu'il a collé,
 * ses réponses aux questions du guide. Tout est à valeurs fermées ou borné, et se revalide ici : une valeur inconnue
 * devient absente, jamais une URL ni un texte libre qui irait au modèle.
 */

/** Les douze apps de conversion (clés de `hub/front` `src/config/appNames.ts`). */
export const ROUTE_APPS = [
  'pianoconvert',
  'guitarconvert',
  'organconvert',
  'bassconvert',
  'violinconvert',
  'saxconvert',
  'fluteconvert',
  'trumpetconvert',
  'singconvert',
  'bandconvert',
  'drumconvert',
  'scoreconvert',
] as const;
export type RouteApp = (typeof ROUTE_APPS)[number];

export const PAGE_KINDS = ['dashboard', 'convert', 'offers', 'account', 'library', 'other'] as const;
export type PageKind = (typeof PAGE_KINDS)[number];

/** Les étapes de l'écran de conversion (`hub/front` `StepId`, `src/containers/transcribe/types/stepTypes.ts`). */
export const STEP_IDS = ['source', 'page-order', 'input', 'staff-instruments', 'transcription-mode', 'difficulty', 'guitar-type', 'instrument-config', 'settings', 'metadata', 'progress'] as const;
export type StepId = (typeof STEP_IDS)[number];

export const ROUTE_SOURCES = ['youtube', 'file', 'record'] as const;
export type RouteSource = (typeof ROUTE_SOURCES)[number];
export const ROUTE_MODES = ['transcription', 'extraction', 'arrangement'] as const;
export type RouteMode = (typeof ROUTE_MODES)[number];
export const DIFFICULTIES = ['simplified', 'complete'] as const;
export type Difficulty = (typeof DIFFICULTIES)[number];

/**
 * Le vocabulaire fermé des questions du guide : le modèle choisit des identifiants, le front écrit les libellés. Trois
 * questions au plus, chacune posée une fois : le format voulu au final, le contenu de l'audio, puis le niveau.
 */
export const ASK_VOCAB = {
  format: ['play', 'pdf', 'midi', 'musicxml', 'guitarpro', 'video'],
  content: ['solo', 'band', 'voice', 'drums', 'score'],
  level: ['simplified', 'complete'],
} as const;
export type AskQuestion = keyof typeof ASK_VOCAB;
export const ASK_QUESTIONS = Object.keys(ASK_VOCAB) as AskQuestion[];
export type AskChoice = (typeof ASK_VOCAB)[AskQuestion][number];
export type Answers = Partial<Record<AskQuestion, AskChoice>>;
/** Les deux qualifications obligatoires avant toute route. */
export const REQUIRED_QUALIFICATIONS = ['format', 'content'] as const satisfies readonly AskQuestion[];

export const isChoice = (question: string, choice: unknown): choice is AskChoice => (ASK_QUESTIONS as string[]).includes(question) && (ASK_VOCAB[question as AskQuestion] as readonly unknown[]).includes(choice);

/** Les modes qu'une app propose (`hub/front` `StepTranscriptionMode.tsx:134-141`). ScoreConvert n'en a aucun : « transcription » est la valeur neutre. */
export function modesOf(app: RouteApp): readonly RouteMode[] {
  if (app === 'bandconvert' || app === 'scoreconvert') return ['transcription'];
  if (app === 'drumconvert') return ['transcription', 'extraction'];
  return ROUTE_MODES;
}

/** La difficulté ne se choisit que pour un arrangement sur ces trois apps. */
export const LEVEL_APPS: readonly RouteApp[] = ['pianoconvert', 'organconvert', 'guitarconvert'];

const LINK_MAX = 120;

const record = z.record(z.string(), z.unknown());
const pick = <T extends readonly [string, ...string[]]>(values: T) => (value: unknown): T[number] | undefined => (typeof value === 'string' && (values as readonly string[]).includes(value) ? value : undefined);

export type Page = { kind: PageKind; app?: RouteApp; step?: StepId };
/** La page de l'utilisateur : un genre fermé, puis l'app et l'étape si elles sont connues. Un genre inconnu rend la page absente. */
export const pageSchema = z.unknown().transform((raw): Page | undefined => {
  const parsed = record.safeParse(raw);
  if (!parsed.success) return undefined;
  const kind = pick(PAGE_KINDS)(parsed.data.kind);
  if (!kind) return undefined;
  const app = pick(ROUTE_APPS)(parsed.data.app);
  const step = pick(STEP_IDS)(parsed.data.step);
  return { kind, ...(app ? { app } : {}), ...(step ? { step } : {}) };
});

export type Link = { title?: string; author?: string };
const bounded = (value: unknown): string | undefined => {
  if (typeof value !== 'string') return undefined;
  const text = Array.from(value.trim()).slice(0, LINK_MAX).join('');
  return text || undefined;
};
/** Le titre et l'auteur d'un lien collé : du texte non fiable, borné. L'adresse ne passe jamais. */
export const linkSchema = z.unknown().transform((raw): Link | undefined => {
  const parsed = record.safeParse(raw);
  if (!parsed.success) return undefined;
  const title = bounded(parsed.data.title);
  const author = bounded(parsed.data.author);
  return title || author ? { ...(title ? { title } : {}), ...(author ? { author } : {}) } : undefined;
});

/** Cette demande répond à une question du guide : le choix de l'utilisateur, dans le vocabulaire fermé. */
export const answerSchema = z.unknown().transform((raw): { question: AskQuestion; choice: AskChoice } | undefined => {
  const parsed = record.safeParse(raw);
  if (!parsed.success) return undefined;
  const { question, choice } = parsed.data;
  return typeof question === 'string' && isChoice(question, choice) ? { question: question as AskQuestion, choice } : undefined;
});

/** Les réponses déjà données à la conversation, que le front garde. */
export const answersSchema = z.unknown().transform((raw): Answers | undefined => {
  const parsed = record.safeParse(raw);
  if (!parsed.success) return undefined;
  const found = Object.fromEntries(ASK_QUESTIONS.flatMap((question) => (isChoice(question, parsed.data[question]) ? [[question, parsed.data[question]]] : [])));
  return Object.keys(found).length ? (found as Answers) : undefined;
});
