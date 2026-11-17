import { listed, median, unique } from './part-facts';
import type { NoteEvent } from './timeline';

/**
 * Les faits de jouabilité d'une partie en tablature (spec front 2026-11-17-chopy-batterie-tablature, lot 2) : la
 * notation porte la corde (`s2`), la frette se déduit de la hauteur, de l'accordage et du capo, comme `fretOn` du front
 * (`src/containers/score-editor/model/tabFrets.ts`) : frette = hauteur − corde à vide − capo, jouable de 0 à 22.
 */
export interface TabInfo {
  mode: string;
  /** La clé d'un accordage du catalogue (`gstd`), sinon les hauteurs MIDI, corde 1 (la plus aiguë) d'abord. */
  tuning: string;
  capo: number;
}

/** `MAX_FRET` du front (`model/tabFrets.ts:5`). */
const MAX_FRET = 22;
/** Un changement de position compté à partir de cet écart de frettes entre deux attaques. */
const SHIFT = 5;

/**
 * Les accordages du front (`src/containers/score-editor/model/tunings.ts`, `TUNINGS`), de la corde grave à l'aiguë ;
 * le contexte envoie la clé (`commands/context.ts`, `presetOf`). Le test du front `model/tunings.test.ts` verrouille ces
 * mêmes valeurs : un accordage changé là-bas se recopie ici.
 */
const PRESETS: Record<string, readonly number[]> = {
  gstd: [40, 45, 50, 55, 59, 64],
  gdrop: [38, 45, 50, 55, 59, 64],
  ghalf: [39, 44, 49, 54, 58, 63],
  gd: [38, 43, 48, 53, 57, 62],
  gdropc: [36, 43, 48, 53, 57, 62],
  gopeng: [38, 43, 50, 55, 59, 62],
  gopend: [38, 45, 50, 54, 57, 62],
  gopene: [40, 47, 52, 56, 59, 64],
  gdadgad: [38, 45, 50, 55, 57, 62],
  gopena: [40, 45, 52, 57, 61, 64],
  gdgcgcd: [38, 43, 48, 55, 60, 62],
  gcgdggd: [36, 43, 50, 55, 55, 62],
  bstd: [28, 33, 38, 43],
  bdrop: [26, 33, 38, 43],
  bhalf: [27, 32, 37, 42],
  bd: [26, 31, 36, 41],
  bdropc: [24, 31, 36, 41],
};

/** Les cordes à vide, corde 1 (la plus aiguë) d'abord, ou `null` si l'accordage ne se lit pas. */
export function openStrings(tuning: string): number[] | null {
  const preset = PRESETS[tuning];
  if (preset) return [...preset].reverse();
  const values = tuning.split(',').map(Number);
  return values.length && values.every((value) => Number.isInteger(value) && value > 0 && value < 128) ? values : null;
}

interface Fretted {
  bar: number;
  t: number;
  frets: number[];
}

/** Les frettes de chaque attaque qui porte ses cordes ; une frette hors de 0..22 compte à part. */
function fretsOf(events: readonly NoteEvent[], open: readonly number[], capo: number): { attacks: Fretted[]; unplayable: number[] } {
  const attacks: Fretted[] = [];
  const unplayable: number[] = [];
  for (const event of events) {
    const frets: number[] = [];
    event.pitches.forEach((pitch, index) => {
      const string = event.strings?.[index];
      const base = string ? open[string - 1] : undefined;
      if (base === undefined) return;
      const fret = pitch - base - capo;
      if (fret < 0 || fret > MAX_FRET) unplayable.push(event.bar);
      else frets.push(fret);
    });
    if (frets.length) attacks.push({ bar: event.bar, t: event.t, frets });
  }
  return { attacks: attacks.sort((one, other) => one.t - other.t), unplayable };
}

const fretted = (attack: Fretted) => attack.frets.filter((fret) => fret > 0);

function highestFret(attacks: readonly Fretted[]): string {
  let best = attacks[0];
  for (const attack of attacks) if (Math.max(...attack.frets) > Math.max(...best.frets)) best = attack;
  return `frette la plus haute ${Math.max(...best.frets)} (m${best.bar})`;
}

/** La position d'une attaque : sa frette la plus basse hors corde à vide. */
function positionsLine(attacks: readonly Fretted[]): string | null {
  const positions = attacks.flatMap((attack) => (fretted(attack).length ? [{ bar: attack.bar, at: Math.min(...fretted(attack)) }] : []));
  if (!positions.length) return null;
  const values = positions.map((position) => position.at);
  const shifts = positions.slice(1).flatMap((position, index) => {
    const before = positions[index].at;
    return Math.abs(position.at - before) >= SHIFT ? [`m${position.bar} (${before}→${position.at})`] : [];
  });
  const moves = shifts.length ? `${shifts.length} changement(s) de ${SHIFT} frettes ou plus : ${listed(shifts, 6)}` : `aucun changement de ${SHIFT} frettes ou plus`;
  return `positions (frette frettée la plus basse de chaque attaque) : médiane ${median(values)}, de ${Math.min(...values)} à ${Math.max(...values)} ; ${moves}`;
}

/** Le plus grand écart de frettes d'un accord, cordes à vide exclues. */
function stretchLine(attacks: readonly Fretted[]): string | null {
  let best: { span: number; bar: number } | null = null;
  for (const attack of attacks) {
    const frets = fretted(attack);
    if (frets.length < 2) continue;
    const span = Math.max(...frets) - Math.min(...frets);
    if (!best || span > best.span) best = { span, bar: attack.bar };
  }
  return best ? `plus grand écart dans un accord : ${best.span} frette(s) (m${best.bar})` : null;
}

/** La ligne de jouabilité d'une partie en tablature, ou `null` sans corde écrite ni accordage lisible. */
export function tabLine(events: readonly NoteEvent[], tab: TabInfo | null | undefined): string | null {
  if (!tab || tab.mode === 'staff') return null;
  const open = openStrings(tab.tuning);
  if (!open) return null;
  const { attacks, unplayable } = fretsOf(events, open, tab.capo);
  if (!attacks.length) return null;
  const opens = attacks.reduce((count, attack) => count + attack.frets.filter((fret) => fret === 0).length, 0);
  const parts = [
    highestFret(attacks),
    `${opens} note(s) à vide`,
    positionsLine(attacks),
    stretchLine(attacks),
    unplayable.length ? `${unplayable.length} note(s) hors de 0 à ${MAX_FRET} sur leur corde (${listed(unique(unplayable).map((bar) => `m${bar}`), 6)})` : null,
  ];
  const tuning = PRESETS[tab.tuning] ? tab.tuning : 'personnalisé';
  return `  Tablature (accordage ${tuning}, capo ${tab.capo}, frettes calculées par le service) : ${parts.filter((part) => part !== null).join(' ; ')}.`;
}
