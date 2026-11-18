import { CUT, midiOf } from './pitch';

/**
 * Le lecteur de la notation de la partition (`renderBar`, `score-editor/model/commands/barNotation.ts` côté front) :
 * `n@temps:voix+voix`, une voix étant `hauteur,hauteur/durée`, et `r@temps/durée` pour un silence. Le temps compte en
 * unités du chiffrage (1 = première pulsation), la durée en noires (lettre, pointée ou non, sinon un nombre). Sur une
 * batterie, la hauteur est le code de l'élément du kit (`kick`, `hh`, `gm57` hors du kit) suivi de ses marques
 * (`snare_accent_flam`) : ces coups sont lus à part, dans `hits` (spec front 2026-11-17-chopy-batterie-tablature). Sur
 * une partie en tablature, la hauteur porte sa corde (`B3~f1s2`).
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
  /** La corde d'une note de tablature (`s2`), 1 pour la plus aiguë. */
  string?: number;
}

/** Un coup de batterie : l'élément du kit, ses marques (`accent`, `ghost`, `flam`, `roll`) et sa liaison. */
export interface BarHit {
  attack: number;
  beat: number;
  duration: number;
  piece: string;
  marks: string[];
  tied: boolean;
  voice: number;
}

export interface BarRest {
  beat: number;
  duration: number;
}

export interface ReadBar {
  notes: BarNote[];
  hits: BarHit[];
  rests: BarRest[];
  /** La mesure a été coupée au plafond (` …`) : ses faits sont incomplets. */
  cut: boolean;
}

const LETTERS: Record<string, number> = { w: 4, h: 2, q: 1, e: 0.5, s: 0.25, t: 0.125 };
const NUMBER = /^\d+(?:\.\d+)?$/;
const ATTACK = /^(\d+)@(\d+(?:\.\d+)?):(.+)$/;
const REST = /^r@(\d+(?:\.\d+)?)\/(.+)$/;
const NOTE = /^([A-G](?:bb|b|##|#)?-?\d{1,2})(~)?(?:f\d)?(?:s(\d{1,2}))?$/;
const HIT = /^([a-z][a-z0-9]{0,7})(~)?((?:_(?:accent|ghost|flam|roll))*)$/;

/** Une durée en noires : `q` 1, `q.` 1,5, `0.33` tel quel. */
export function durationOf(text: string): number | null {
  const letter = LETTERS[text[0]];
  if (letter !== undefined && (text.length === 1 || text === `${text[0]}.`)) return text.length === 2 ? letter * 1.5 : letter;
  return NUMBER.test(text) ? Number(text) : null;
}

type Read = { notes: BarNote[]; hits: BarHit[] };

/** Une hauteur ou un coup de batterie, ajouté à `read` ; `false` si le texte n'est ni l'un ni l'autre. */
function readWritten(written: string, at: Omit<BarNote, 'pitch' | 'name' | 'tied'>, read: Read): boolean {
  const note = NOTE.exec(written);
  const pitch = note ? midiOf(note[1]) : null;
  if (note && pitch !== null) return read.notes.push({ ...at, pitch, name: note[1], tied: note[2] === '~', ...(note[3] ? { string: Number(note[3]) } : {}) }) > 0;
  const hit = HIT.exec(written);
  if (!hit) return false;
  return read.hits.push({ ...at, piece: hit[1], marks: hit[3].split('_').filter(Boolean), tied: hit[2] === '~' }) > 0;
}

function voiceNotes(attack: number, beat: number, text: string, voice: number): Read | null {
  const slash = text.lastIndexOf('/');
  const duration = durationOf(text.slice(slash + 1));
  if (slash < 1 || duration === null) return null;
  const read: Read = { notes: [], hits: [] };
  const at = { attack, beat, duration, voice };
  return text.slice(0, slash).split(',').every((written) => readWritten(written, at, read)) ? read : null;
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
  for (const read of voices) {
    bar.notes.push(...(read?.notes ?? []));
    bar.hits.push(...(read?.hits ?? []));
  }
  return true;
}

/** Une mesure lue, ou `null` si le texte ne suit pas la notation (le schéma l'a déjà refusé : défense en profondeur). */
export function readBar(text: string): ReadBar | null {
  const cut = text.endsWith(CUT);
  const bar: ReadBar = { notes: [], hits: [], rests: [], cut };
  if (text === 'rest') return bar;
  const body = cut ? text.slice(0, -CUT.length) : text;
  return body.split(' ').every((token) => readToken(token, bar)) ? bar : null;
}
