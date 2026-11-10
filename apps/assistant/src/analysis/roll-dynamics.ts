import { listed, median, unique } from './part-facts';
import { briefIsolated } from './score-voices';
import type { NoteEvent } from './timeline';

/**
 * Dynamique et artefacts probables du roll (spec 2026-11-10-chopy-analyse-musicale §4.2 bis) : un MIDI porte ses
 * vélocités, pas de nuances écrites. Les seuils sont affichés dans les faits, jamais cachés au modèle.
 */

/** Un crescendo ou decrescendo « net » : au moins cette variation de vélocité moyenne d'une mesure… */
export const DYNAMIC_SWING = 16;
/** …sur au moins ce nombre de mesures consécutives. */
export const DYNAMIC_BARS = 3;

const velocitiesOf = (events: readonly NoteEvent[]) => events.flatMap((event) => (event.onsets.length && event.velocity !== undefined ? [event.velocity] : []));

/** La vélocité moyenne de chaque mesure jouée, triée par mesure. */
function barMeans(events: readonly NoteEvent[]): { bar: number; mean: number }[] {
  const sums = new Map<number, { total: number; count: number }>();
  for (const event of events) {
    if (!event.onsets.length || event.velocity === undefined) continue;
    const sum = sums.get(event.bar) ?? { total: 0, count: 0 };
    sum.total += event.velocity;
    sum.count += 1;
    sums.set(event.bar, sum);
  }
  return [...sums].map(([bar, { total, count }]) => ({ bar, mean: total / count })).sort((one, other) => one.bar - other.bar);
}

interface Swing {
  from: { bar: number; mean: number };
  to: { bar: number; mean: number };
}

type Mean = { bar: number; mean: number };

/** Le sens de la vélocité moyenne d'une mesure à la suivante ; `null` si elles ne se suivent pas. */
const stepOf = (before: Mean, after: Mean | undefined) => (after && after.bar === before.bar + 1 ? Math.sign(after.mean - before.mean) : null);

/** Les montées et descentes monotones de la vélocité moyenne sur des mesures consécutives. */
function swingsOf(means: readonly Mean[]): Swing[] {
  const swings: Swing[] = [];
  let start = 0;
  let direction = 0;
  for (let index = 1; index <= means.length; index += 1) {
    const step = stepOf(means[index - 1], means[index]);
    const continues = step !== null && (step === 0 || direction === 0 || step === direction);
    if (continues) {
      direction ||= step;
      continue;
    }
    swings.push({ from: means[start], to: means[index - 1] });
    start = step === null ? index : index - 1;
    direction = step ?? 0;
  }
  return swings.filter(({ from, to }) => to.bar - from.bar + 1 >= DYNAMIC_BARS && Math.abs(to.mean - from.mean) >= DYNAMIC_SWING);
}

const shownSwing = ({ from, to }: Swing) => `m${from.bar}-${to.bar} (${Math.round(from.mean)}→${Math.round(to.mean)})`;
const none = (items: readonly string[], max = 6, empty = 'aucune') => (items.length ? listed(items, max) : empty);

export function dynamicsLine(events: readonly NoteEvent[]): string | null {
  const velocities = velocitiesOf(events);
  if (!velocities.length) return null;
  const mean = Math.round(velocities.reduce((total, velocity) => total + velocity, 0) / velocities.length);
  const swings = swingsOf(barMeans(events));
  const up = swings.filter(({ from, to }) => to.mean > from.mean).map(shownSwing);
  const down = swings.filter(({ from, to }) => to.mean < from.mean).map(shownSwing);
  const rule = `≥ ${DYNAMIC_SWING} de vélocité moyenne sur ${DYNAMIC_BARS} mesures consécutives ou plus`;
  return `  Dynamique (vélocités MIDI, 1-127) : moyenne ${mean}, de ${Math.min(...velocities)} à ${Math.max(...velocities)} ; crescendos nets (${rule}) : ${none(up, 6, 'aucun')} ; decrescendos nets : ${none(down, 6, 'aucun')}.`;
}

/** Une vélocité aberrante : quasi nulle, ou très loin de la médiane de sa piste. */
const VELOCITY_FLOOR = 10;
const VELOCITY_GAP = 60;

function aberrant(events: readonly NoteEvent[]): string[] {
  const byLine = new Map<string, NoteEvent[]>();
  for (const event of events) if (event.velocity !== undefined) byLine.set(event.line, [...(byLine.get(event.line) ?? []), event]);
  return [...byLine.values()].flatMap((line) => {
    const middle = median(velocitiesOf(line));
    return line.filter(({ velocity = middle }) => velocity <= VELOCITY_FLOOR || Math.abs(velocity - middle) >= VELOCITY_GAP).map((event) => `m${event.bar} ${event.line} ${event.velocity}`);
  });
}

/** Deux notes de même hauteur (ou deux coups de la même pièce) au même instant sur la même piste. */
function stacked(events: readonly NoteEvent[]): string[] {
  const seen = new Map<string, { at: string; count: number }>();
  for (const event of events) {
    const key = `${event.line}|${event.t}|${event.names[0]}`;
    const entry = seen.get(key) ?? { at: `m${event.bar} ${event.line} ${event.names[0]}`, count: 0 };
    entry.count += 1;
    seen.set(key, entry);
  }
  return [...seen.values()].filter(({ count }) => count > 1).map(({ at, count }) => `${at}×${count}`);
}

/** Les artefacts probables du MIDI ; `tonal` : les notes des pistes mélodiques (un coup de batterie est bref par nature). */
export function rollArtefactsLine(events: readonly NoteEvent[], tonal: readonly NoteEvent[]): string {
  const facts = [
    `notes isolées très brèves (≤ triple croche, aucune attaque voisine à moins d'une noire, batterie exclue) : ${none(unique(briefIsolated(tonal)), 8)}`,
    `vélocités aberrantes (≤ ${VELOCITY_FLOOR}, ou à ${VELOCITY_GAP} ou plus de la médiane de la piste) : ${none(aberrant(events), 8)}`,
    `notes empilées à l'identique (même hauteur ou même pièce, même instant, même piste) : ${none(stacked(events), 8)}`,
  ];
  return `ARTEFACTS PROBABLES DU MIDI — ${facts.join(' ; ')}.`;
}
