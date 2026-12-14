import { z } from 'zod';

/**
 * Les symboles d'accords imprimés sur la partition (`<harmony>` du MusicXML, front `printedChords.ts`) : ce que
 * l'utilisateur voit au-dessus de la portée. Sans eux, Chopy ne connaissait que ses propres étiquettes, calculées sur
 * les notes, et pouvait contredire la partition (« Bb » dit, « A# » imprimé : retour client du 2026-11-20).
 */

/**
 * Un accord à la Chopy : fondamentale, qualité faite des seuls éléments d'accord (maj, Maj, ma, Ma, min, mi, dim,
 * aug, sus, add, alt, omit, no, 6/9, m, M, o, °, ø, Ø, Δ, ^, +, -, #, b, chiffres, parenthèses, virgule), basse après « / » ;
 * ou « N.C. ».
 * 24 signes au plus. Rien d'autre ne part au modèle : pas même un mot collé à une fondamentale (« Cignoreall »).
 * Même motif côté front (`printedChords.ts`).
 */
export const CHORD_SYMBOL = /^(?=.{1,24}$)(?:N\.C\.|[A-G][#b]?(?:maj|Maj|ma|Ma|min|mi|dim|aug|sus|add|alt|omit|no|6\/9|[mMo°øØΔ^+\-#b(),]|\d)*(?:\/[A-G][#b]?)?)$/;
/** Large devant une vraie partition (2 à 3 accords par mesure), étroit devant un client forgé. */
export const PRINTED_CHORDS_MAX = 2000;

const printedChordSchema = z.object({
  measure: z.int().min(1).max(10_000),
  part: z.int().min(1).max(64),
  beat: z.number().min(0).max(64),
  symbol: z.string().max(24).regex(CHORD_SYMBOL),
});

/**
 * Un accord que le service ne reconnaît pas (motif du front plus large que celui-ci, après une évolution d'un seul
 * côté) est écarté, pas refusé : sinon tout le contexte d'analyse tombait, et Chopy avec.
 */
export const printedChordsSchema = z.preprocess(
  (value) => (Array.isArray(value) ? value.filter((chord) => printedChordSchema.safeParse(chord).success) : value),
  z.array(printedChordSchema).max(PRINTED_CHORDS_MAX).optional(),
);

export type PrintedChord = NonNullable<z.infer<typeof printedChordsSchema>>[number];

/** Une ligne par partie : `m3 Bb@1 F/A@3 | m4 Gm@1`, dans l'ordre des mesures puis des temps. */
function partLine(chords: readonly PrintedChord[]): string {
  const bars = new Map<number, string[]>();
  [...chords]
    .sort((one, other) => one.measure - other.measure || one.beat - other.beat)
    .forEach(({ measure, beat, symbol }) => bars.set(measure, [...(bars.get(measure) ?? []), `${symbol}@${beat}`]));
  return [...bars].map(([measure, cells]) => `m${measure} ${cells.join(' ')}`).join(' | ');
}

/** Le bloc ACCORDS IMPRIMÉS, `null` sans accord imprimé (accords masqués, ou aucun dans le fichier). */
export function printedChordsBlock(chords: readonly PrintedChord[] | undefined, partNames: readonly string[]): string | null {
  if (!chords?.length) return null;
  const parts = [...new Set(chords.map(({ part }) => part))].sort((one, other) => one - other);
  const lines = parts.map((part) => `PARTIE ${part} ${partNames[part - 1] ?? ''}`.trim() + ` : ${partLine(chords.filter((chord) => chord.part === part))}`);
  return `ACCORDS IMPRIMÉS — les symboles écrits au-dessus de la portée, ceux que l'utilisateur voit (symbole@temps) ; ils font foi pour toute question sur les accords affichés :\n${lines.join('\n')}`;
}
