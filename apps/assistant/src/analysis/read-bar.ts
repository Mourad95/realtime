import { CUT, midiOf } from './pitch';

/**
 * Le lecteur de la notation de la partition (`renderBar`, `score-editor/model/commands/barNotation.ts` côté front) :
 * `n@temps:voix+voix`, une voix étant `hauteur,hauteur/durée`, et `r@temps/durée` pour un silence. Le temps compte en
 * unités du chiffrage (1 = première pulsation), la durée en noires (lettre, pointée ou non, sinon un nombre).
 */
export interface BarNote {
  /** Le rang de l'attaque dans la mesure, tel qu'écrit (`n@`). */
  attack: number;
  beat: number;
  /** En noires. */
  duration: number;
  pitch: number;
  /** L'orthographe de la partition, sans liaison ni doigté : `Cb4` reste `Cb4`. */
  name: string;
  /** La note se lie à la suivante de même hauteur (`~`). */
  tied: boolean;
  /** La voix de l'attaque, 0 pour la première écrite. */
  voice: number;
}

export interface BarRest {
  beat: number;
  duration: number;
}

export interface ReadBar {
  notes: BarNote[];
  rests: BarRest[];
  /** La mesure a été coupée au plafond (` …`) : ses faits sont incomplets. */
  cut: boolean;
}

const LETTERS: Record<string, number> = { w: 4, h: 2, q: 1, e: 0.5, s: 0.25, t: 0.125 };
const NUMBER = /^\d+(?:\.\d+)?$/;
const ATTACK = /^(\d+)@(\d+(?:\.\d+)?):(.+)$/;
const REST = /^r@(\d+(?:\.\d+)?)\/(.+)$/;
const NOTE = /^([A-G](?:bb|b|##|#)?-?\d{1,2})(~)?(?:f\d)?$/;

/** Une durée en noires : `q` 1, `q.` 1,5, `0.33` tel quel. */
export function durationOf(text: string): number | null {
  const letter = LETTERS[text[0]];
  if (letter !== undefined && (text.length === 1 || text === `${text[0]}.`)) return text.length === 2 ? letter * 1.5 : letter;
  return NUMBER.test(text) ? Number(text) : null;
}

function voiceNotes(attack: number, beat: number, text: string, voice: number): BarNote[] | null {
  const slash = text.lastIndexOf('/');
  const duration = durationOf(text.slice(slash + 1));
  if (slash < 1 || duration === null) return null;
  const notes: BarNote[] = [];
  for (const written of text.slice(0, slash).split(',')) {
    const match = NOTE.exec(written);
    const pitch = match ? midiOf(match[1]) : null;
    if (!match || pitch === null) return null;
    notes.push({ attack, beat, duration, pitch, name: match[1], tied: match[2] === '~', voice });
  }
  return notes;
}

function readToken(token: string, bar: ReadBar): boolean {
  const rest = REST.exec(token);
  if (rest) {
    const duration = durationOf(rest[2]);
    if (duration !== null) bar.rests.push({ beat: Number(rest[1]), duration });
    return duration !== null;
  }
  const match = ATTACK.exec(token);
  if (!match) return false;
  const voices = match[3].split('+').map((text, voice) => voiceNotes(Number(match[1]), Number(match[2]), text, voice));
  if (voices.some((notes) => notes === null)) return false;
  for (const notes of voices) bar.notes.push(...(notes ?? []));
  return true;
}

/** Une mesure lue, ou `null` si le texte ne suit pas la notation (le schéma l'a déjà refusé : défense en profondeur). */
export function readBar(text: string): ReadBar | null {
  const cut = text.endsWith(CUT);
  const bar: ReadBar = { notes: [], rests: [], cut };
  if (text === 'rest') return bar;
  const body = cut ? text.slice(0, -CUT.length) : text;
  return body.split(' ').every((token) => readToken(token, bar)) ? bar : null;
}
