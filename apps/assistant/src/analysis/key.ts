import { pitchClass } from './pitch';
import type { NoteEvent } from './timeline';

/**
 * La tonalité estimée (spec 2026-11-10-chopy-analyse-musicale §4.3, D6) : profils de Krumhansl et Kessler (1982),
 * corrélés à l'histogramme des classes de hauteur pondéré par la durée, comme `bancs/faits2.mjs`. Une estimation,
 * jamais une lecture : le rendu le dit, et sous `KEY_GAP` d'écart entre les deux premières, elle se dit « ambiguë ».
 */
const MAJOR = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88];
const MINOR = [6.33, 2.68, 3.52, 5.38, 2.6, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17];

/**
 * L'écart minimal de corrélation entre la première et la deuxième tonalité pour en nommer une. Relevé le 2026-11-10
 * sur les 21 contextes tonals des fixtures du front (les 5 partitions du banc en font partie) : la première tonalité
 * tombe dans l'armure 20 fois sur 20 (la basse en tablature, sans armure, mise à part), avec des écarts de 0,034 à
 * 0,321. Les deux sous 0,04 (0,034 et 0,038) opposent deux tonalités voisines d'une altération : le fait les dit
 * ambiguës plutôt que de trancher, un fait faux coûtant plus qu'un fait absent. Le mode (majeur ou relatif mineur)
 * ne se vérifie pas sur l'armure : aucune mesure ne le calibre.
 */
export const KEY_GAP = 0.04;

export type Mode = 'major' | 'minor';

export interface KeyGuess {
  tonic: number;
  mode: Mode;
  /** Corrélation de Pearson, 1 = parfait. */
  r: number;
}

export interface KeyEstimate {
  ranked: KeyGuess[];
  ambiguous: boolean;
}

function pearson(one: readonly number[], other: readonly number[]): number {
  const mean = (values: readonly number[]) => values.reduce((sum, value) => sum + value, 0) / values.length;
  const [ma, mb] = [mean(one), mean(other)];
  let [num, da, db] = [0, 0, 0];
  for (let index = 0; index < one.length; index += 1) {
    const [a, b] = [one[index] - ma, other[index] - mb];
    num += a * b;
    da += a * a;
    db += b * b;
  }
  return da && db ? num / Math.sqrt(da * db) : 0;
}

/** Les 24 tonalités, de la plus probable à la moins probable. */
export function rankKeys(histogram: readonly number[]): KeyGuess[] {
  const guesses: KeyGuess[] = [];
  for (let tonic = 0; tonic < 12; tonic += 1) {
    const rotated = histogram.map((_, index) => histogram[(index + tonic) % 12]);
    guesses.push({ tonic, mode: 'major', r: pearson(rotated, MAJOR) }, { tonic, mode: 'minor', r: pearson(rotated, MINOR) });
  }
  return guesses.sort((one, other) => other.r - one.r);
}

/** L'histogramme des classes de hauteur, pondéré par la durée. */
export function histogramOf(events: readonly NoteEvent[]): number[] {
  const histogram = Array.from({ length: 12 }, () => 0);
  for (const event of events) for (const pitch of event.pitches) histogram[pitchClass(pitch)] += event.d;
  return histogram;
}

/** `null` sans aucune note tonale : pas de tonalité à estimer (batterie seule, mesures vides). */
export function estimateKey(events: readonly NoteEvent[]): KeyEstimate | null {
  const histogram = histogramOf(events);
  if (!histogram.some((weight) => weight > 0)) return null;
  const ranked = rankKeys(histogram);
  return { ranked, ambiguous: ranked[0].r - ranked[1].r < KEY_GAP };
}

/** La position de l'armure (quintes, −5 à 6) d'une tonalité : celle du majeur relatif pour un mineur. */
export function fifthsOf({ tonic, mode }: Pick<KeyGuess, 'tonic' | 'mode'>): number {
  const major = mode === 'minor' ? (tonic + 3) % 12 : tonic;
  const fifths = (major * 7) % 12;
  return fifths > 6 ? fifths - 12 : fifths;
}

const LETTERS = ['F', 'C', 'G', 'D', 'A', 'E', 'B'];
const ACCIDENTALS: Record<number, string> = { [-2]: 'bb', [-1]: 'b', 0: '', 1: '#', 2: '##' };

/**
 * Le nom d'une hauteur dans une armure : sur la ligne des quintes, l'orthographe la plus proche du centre de la gamme
 * (armure + 2). À égalité (la sixte augmentée ou mineure d'une gamme), le dièse en mineur (la sensible), le bémol en
 * majeur. Le roll écrit tout en dièses : ce nom-là suit la tonalité estimée (`Bb3` en fa majeur, pas `A#3`).
 */
export function spell(midi: number, fifths: number, mode: Mode = 'major'): string {
  const base = (pitchClass(midi) * 7) % 12;
  const center = fifths + 2;
  const candidates = [base - 12, base, base + 12].sort((one, other) => Math.abs(one - center) - Math.abs(other - center) || (mode === 'minor' ? other - one : one - other));
  const position = candidates[0];
  const accidental = Math.floor((position + 1) / 7);
  const letter = LETTERS[(((position + 1) % 7) + 7) % 7];
  return `${letter}${ACCIDENTALS[accidental] ?? ''}${Math.floor((midi - accidental) / 12) - 1}`;
}

/** Les classes de hauteur diatoniques d'une armure (majeur naturel ; la sensible du mineur se signale à part). */
export function diatonic(fifths: number): Set<number> {
  return new Set(Array.from({ length: 7 }, (_, index) => (((fifths - 1 + index) * 7) % 12 + 12) % 12));
}

const FR: Record<string, string> = { C: 'do', D: 'ré', E: 'mi', F: 'fa', G: 'sol', A: 'la', B: 'si' };
const FR_ACCIDENTALS: Record<string, string> = { '': '', '#': '♯', b: '♭' };

/** Le nom français d'une tonalité, orthographié selon son armure : ré♭ majeur (5 bémols), pas do♯ majeur (7 dièses). */
export function keyName(key: Pick<KeyGuess, 'tonic' | 'mode'>): string {
  const [, letter, accidental] = /^([A-G])(#|b)?/.exec(spell(60 + key.tonic, fifthsOf(key), key.mode)) ?? [];
  return `${FR[letter]}${FR_ACCIDENTALS[accidental ?? '']} ${key.mode === 'major' ? 'majeur' : 'mineur'}`;
}
