import { z } from 'zod';
import { contextSchema, renderAssistantContext } from '../context/context';
import { renderRollContext, rollContextSchema } from '../context/roll-context';

/**
 * Le contexte de l'Analyse (spec 2026-11-10-chopy-analyse-musicale §4.2, §4.2 bis) : celui de l'Édition, étendu sans
 * le toucher. Le schéma et le rendu de l'Édition ne bougent pas (`analysis-context.spec.ts` les fige) : relever leur
 * plafond changerait les limites, le prompt et le golden de l'Édition. Trois écarts : un plafond de notes plus haut
 * (une analyse porte sur le morceau entier), la fenêtre envoyée au-delà, et la transposition des parties.
 */

/**
 * Le plafond de départ de la spec. Relevé le 2026-11-10 sur les 22 contextes du front (`__export__`) : 68 432
 * caractères et 835 entrées au plus ; au-delà, le front envoie une fenêtre (`notesWindow`).
 */
export const ANALYSIS_NOTES_MAX = 60_000;
export const ANALYSIS_ENTRIES = 900;

const total = (notes: readonly { text: string }[]) => notes.reduce((sum, { text }) => sum + text.length, 0);

/** Une entrée de notes de l'Édition, sa notation et ses bornes de ligne comprises : seuls le nombre et la longueur totale changent. */
const scoreEntry = contextSchema.shape.notes.unwrap().element;
const rollEntry = rollContextSchema.shape.notes.unwrap().element;

const analysisNotes = <T extends z.ZodType<{ text: string }>>(entry: T) =>
  z
    .array(entry)
    .max(ANALYSIS_ENTRIES)
    .refine((notes) => total(notes) <= ANALYSIS_NOTES_MAX)
    .optional();

const at = () => z.int().min(1).max(10_000);

/**
 * `Part.transpose` du front (`scoreModel.ts:98-102`), comme `<transpose>` en MusicXML : l'intervalle de l'écrit au
 * réel. Les deux valeurs servent à orthographier une note écrite.
 */
const transposeSchema = z.object({ chromatic: z.int().min(-48).max(48), diatonic: z.int().min(-28).max(28) });

export const analysisContextSchema = contextSchema.extend({
  parts: z.array(contextSchema.shape.parts.element.extend({ transpose: transposeSchema.optional() })).max(64),
  notes: analysisNotes(scoreEntry),
  notesWindow: z
    .object({ fromMeasure: at(), toMeasure: at() })
    .refine((window) => window.toMeasure >= window.fromMeasure)
    .optional(),
});
export type AnalysisContext = z.infer<typeof analysisContextSchema>;

export const rollAnalysisContextSchema = rollContextSchema.extend({
  notes: analysisNotes(rollEntry),
  notesWindow: z
    .object({ fromBar: at(), toBar: at() })
    .refine((window) => window.toBar >= window.fromBar)
    .optional(),
});
export type RollAnalysisContext = z.infer<typeof rollAnalysisContextSchema>;

/** La partie transpositrice : les notes envoyées sont en hauteur réelle, l'écart dit comment les écrire. */
function transposeLines(parts: AnalysisContext['parts']): string[] {
  return parts.flatMap(({ transpose }, index) => {
    if (!transpose || (transpose.chromatic === 0 && transpose.diatonic === 0)) return [];
    return [`part ${index + 1} transposes: written + (${transpose.chromatic} semitones, ${transpose.diatonic} steps) = sounding`];
  });
}

/** L'en-tête des notes : `notes:` seul pour un morceau entier, la fenêtre et le total sinon. */
const notesHead = (window: { from: number; to: number } | undefined, unit: string, count: number) => (window ? `notes: ${unit} ${window.from}-${window.to} of ${count}` : 'notes:');

/** L'en-tête de l'Édition, rendu par son propre code (sans notes), puis la transposition et les notes de l'Analyse. */
export function renderAnalysisContext(data: AnalysisContext): string {
  const { notes = [], notesWindow, parts, ...rest } = data;
  const head = renderAssistantContext({ ...rest, parts: parts.map(({ transpose: _transpose, ...part }) => part) });
  const window = notesWindow && { from: notesWindow.fromMeasure, to: notesWindow.toMeasure };
  const lines = notes.length ? [notesHead(window, 'measures', data.measureCount), ...notes.map(({ measure, part, staff, text }) => `m${measure} p${part} s${staff}: ${text}`)] : [];
  return [head, ...transposeLines(parts), ...lines].join('\n');
}

export function renderRollAnalysisContext(data: RollAnalysisContext): string {
  const { notes = [], notesWindow, ...rest } = data;
  const head = renderRollContext(rest);
  const window = notesWindow && { from: notesWindow.fromBar, to: notesWindow.toBar };
  const lines = notes.length ? [notesHead(window, 'bars', data.bars), ...notes.map(({ bar, track, text }) => `b${bar} t${track}: ${text}`)] : [];
  return [head, ...lines].join('\n');
}
