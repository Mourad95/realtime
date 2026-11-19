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

/** Les modes qu'une app propose (`hub/front` `StepTranscriptionMode.tsx:134-141`). ScoreConvert n'en a aucun : « transcription » est la valeur neutre. */
export function modesOf(app: RouteApp): readonly RouteMode[] {
  if (app === 'bandconvert' || app === 'scoreconvert') return ['transcription'];
  if (app === 'drumconvert') return ['transcription', 'extraction'];
  return ROUTE_MODES;
}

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
