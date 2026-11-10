import { CUT, midiOf } from './pitch';

/**
 * Le lecteur de la notation du roll (`renderRollBar`, `score/roll-assistant/rollNotation.ts` côté front) :
 * `@temps:hauteur/durée~vélocité`, ou `@temps:pièce/durée~vélocité` pour la batterie. Temps et durée comptent en
 * pulsations du chiffrage de la mesure (unité du dénominateur). Les hauteurs viennent d'un MIDI : leur orthographe
 * (dièses) n'est pas celle d'une partition.
 */
export interface RollNote {
  beat: number;
  /** En pulsations du chiffrage. */
  duration: number;
  /** `null` pour une pièce de batterie. */
  pitch: number | null;
  name: string;
  /** La pièce de batterie (`kick`, `snare`…), absente pour une note. */
  piece?: string;
  velocity?: number;
}

export interface ReadRollBar {
  notes: RollNote[];
  cut: boolean;
}

const TOKEN = /^@(\d+(?:\.\d+)?):([A-G][#b]?-?\d{1,2}|[a-z][a-z0-9]{0,7})\/(\d+(?:\.\d+)?)(?:~(\d{1,3}))?$/;

function readToken(token: string): RollNote | null {
  const match = TOKEN.exec(token);
  if (!match) return null;
  const [, beat, name, duration, velocity] = match;
  const pitch = midiOf(name);
  const note: RollNote = { beat: Number(beat), duration: Number(duration), pitch, name };
  if (pitch === null) note.piece = name;
  if (velocity !== undefined) note.velocity = Number(velocity);
  return note;
}

/** Une mesure du roll lue, ou `null` si le texte ne suit pas la notation. */
export function readRollBar(text: string): ReadRollBar | null {
  const cut = text.endsWith(CUT);
  if (text === 'rest') return { notes: [], cut: false };
  const notes = (cut ? text.slice(0, -CUT.length) : text).split(' ').map(readToken);
  return notes.every((note) => note !== null) ? { notes: notes as RollNote[], cut } : null;
}
