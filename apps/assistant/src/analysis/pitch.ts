/**
 * Les hauteurs de la notation envoyée au modèle (`context/context.ts`, `context/roll-context.ts`) : une lettre, une
 * altération, une octave scientifique (C4 = do central = MIDI 60, comme `parsePitch` du roll côté front).
 */
const STEP: Record<string, number> = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };
const ALTER: Record<string, number> = { '': 0, b: -1, bb: -2, '#': 1, '##': 2 };
const NAME = /^([A-G])(bb|b|##|#)?(-?\d{1,2})$/;

/** La hauteur MIDI d'un nom (`Bb4`, `G#3`, `Cb4`), ou `null` s'il ne se lit pas. L'orthographe ne change rien au son. */
export function midiOf(name: string): number | null {
  const match = NAME.exec(name);
  if (!match) return null;
  const [, step, alter = '', octave] = match;
  return 12 * (Number(octave) + 1) + STEP[step] + ALTER[alter];
}

/** La classe de hauteur (0 = do), toujours positive. */
export const pitchClass = (midi: number): number => ((midi % 12) + 12) % 12;

/** Le marqueur d'une mesure coupée au plafond de caractères, commun aux deux notations. */
export const CUT = ' …';
