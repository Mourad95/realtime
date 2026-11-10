import { histogramOf } from './key';
import { listed, median, onsetsByBar, speedsOf, unique, writtenName } from './part-facts';
import { BENCH_NAMES } from './chords';
import type { NoteEvent, Timeline } from './timeline';

/**
 * Conduite des voix et artefacts probables de la partition (spec §4.3), portés de `bancs/faits2.mjs`. Les voix
 * extrêmes seulement : les voix intérieures ne sont pas calculées, et le fait le dit pour que le prompt ne laisse pas
 * croire le contraire.
 */

interface Outer {
  bar: number;
  low: { pitch: number; name: string };
  high: { pitch: number; name: string };
}

/** Les notes qui sonnent à l'instant `t` d'une mesure. Une note de la partition ne dépasse pas sa mesure. */
const soundingAt = (events: readonly NoteEvent[], t: number) => events.filter((event) => event.t <= t + 1e-9 && event.t + event.d > t + 1e-9);

function extremes(events: readonly NoteEvent[], bar: number): Outer | null {
  const notes = events.flatMap((event) => event.pitches.map((pitch) => ({ pitch, name: writtenName(event, pitch) })));
  if (notes.length < 2) return null;
  const low = notes.reduce((one, other) => (other.pitch < one.pitch ? other : one));
  const high = notes.reduce((one, other) => (other.pitch > one.pitch ? other : one));
  return high.pitch > low.pitch ? { bar, low, high } : null;
}

/** Basse et soprano à chaque attaque, toutes parties tonales confondues. */
function outerVoices(events: readonly NoteEvent[]): Outer[] {
  const byBar = new Map<number, NoteEvent[]>();
  for (const event of events) byBar.set(event.bar, [...(byBar.get(event.bar) ?? []), event]);
  const outer: Outer[] = [];
  for (const bar of [...byBar.keys()].sort((one, other) => one - other)) {
    const inBar = byBar.get(bar) ?? [];
    const times = unique(inBar.filter((event) => event.onsets.length > 0).map((event) => event.t)).sort((one, other) => one - other);
    for (const t of times) {
      const pair = extremes(soundingAt(inBar, t), bar);
      if (pair) outer.push(pair);
    }
  }
  return outer;
}

/** Quintes et octaves consécutives par mouvement direct entre les voix extrêmes. */
function parallels(outer: readonly Outer[]): string[] {
  const found: string[] = [];
  for (let index = 1; index < outer.length; index += 1) {
    const [before, after] = [outer[index - 1], outer[index]];
    const [one, other] = [(before.high.pitch - before.low.pitch) % 12, (after.high.pitch - after.low.pitch) % 12];
    if (one !== other || (one !== 7 && one !== 0)) continue;
    const [bass, soprano] = [after.low.pitch - before.low.pitch, after.high.pitch - before.high.pitch];
    if (bass === 0 || soprano === 0 || Math.sign(bass) !== Math.sign(soprano)) continue;
    found.push(`m${after.bar} ${one === 7 ? 'quintes' : 'octaves'} ${before.low.name}-${before.high.name}→${after.low.name}-${after.high.name}`);
  }
  return found;
}

const mean = (events: readonly NoteEvent[]) => {
  const pitches = events.flatMap((event) => event.pitches);
  return pitches.reduce((total, pitch) => total + pitch, 0) / Math.max(pitches.length, 1);
};

/** Les mesures où la portée grave d'un piano passe au-dessus de la portée aiguë (portée grave = moyenne la plus basse). */
function crossings(events: readonly NoteEvent[]): string[] {
  const lines = unique(events.map((event) => event.line));
  if (lines.length < 2) return [];
  const sorted = lines.map((line) => ({ line, events: events.filter((event) => event.line === line) })).sort((one, other) => mean(one.events) - mean(other.events));
  const [low, high] = [sorted[0].events, sorted[sorted.length - 1].events];
  const bars = low.flatMap((event) => {
    const over = soundingAt(high.filter((other) => other.bar === event.bar), event.t).flatMap((other) => other.pitches);
    return over.length && Math.max(...event.pitches) > Math.min(...over) ? [`m${event.bar}`] : [];
  });
  return unique(bars);
}

export function voicesLine(parts: readonly { type: string }[], timeline: Timeline): string {
  const tonal = timeline.events.filter((event) => parts[event.part - 1]?.type !== 'drums');
  const found = parallels(outerVoices(tonal));
  const pianos = parts.flatMap((part, index) => (part.type === 'piano' ? [index + 1] : []));
  const crossed = pianos.flatMap((part) => crossings(timeline.events.filter((event) => event.part === part)));
  const hasHands = pianos.some((part) => unique(timeline.events.filter((event) => event.part === part).map((event) => event.line)).length > 1);
  const parallel = `quintes/octaves parallèles consécutives : ${found.length}${found.length ? ` (${listed(found, 8)})` : ''}`;
  const hands = hasHands ? ` ; croisements main gauche au-dessus de la main droite : ${crossed.length} mesure(s)${crossed.length ? ` (${listed(crossed, 8)})` : ''}` : '';
  return `CONDUITE DES VOIX (voix extrêmes seulement, toutes parties ; les voix intérieures ne sont pas calculées) — ${parallel}${hands}. Dans un arrangement transcrit, ces relevés signalent surtout des endroits à réécouter, pas des fautes d'école.`;
}

/** Au-delà, une figure tient de l'artefact plus que du jeu humain : seuil affiché dans le fait, jamais caché. */
export const IMPOSSIBLE_PER_SECOND = 16;
/** Une note isolée très brève : au plus une triple croche, sans autre attaque de sa ligne à moins d'une noire. */
const BRIEF_QUARTERS = 0.125;

export function briefIsolated(events: readonly NoteEvent[]): string[] {
  const attacks = events.filter((event) => event.onsets.length > 0).sort((one, other) => one.line.localeCompare(other.line) || one.t - other.t);
  return attacks.flatMap((event, index) => {
    if (event.d > BRIEF_QUARTERS) return [];
    const near = [attacks[index - 1], attacks[index + 1]].some((other) => other && other.line === event.line && Math.abs(other.t - event.t) < 1);
    return near ? [] : [`m${event.bar}`];
  });
}

function denseBars(events: readonly NoteEvent[]): string[] {
  const counts = onsetsByBar(events);
  const middle = median([...counts.values()]);
  return [...counts].filter(([, count]) => count > 3 * middle && count > 20).map(([bar, count]) => `m${bar} (${count} attaques, médiane ${middle})`);
}

function clusters(events: readonly NoteEvent[]): string[] {
  return unique(
    events.flatMap((event) => {
      const sorted = [...event.pitches].sort((one, other) => one - other);
      return sorted.some((pitch, index) => index >= 2 && pitch - sorted[index - 2] <= 3) ? [`m${event.bar}`] : [];
    }),
  );
}

function rareClasses(events: readonly NoteEvent[]): string[] {
  const histogram = histogramOf(events);
  const total = histogram.reduce((sum, weight) => sum + weight, 0);
  return histogram.flatMap((weight, pc) => (weight > 0 && weight < 0.003 * total ? [BENCH_NAMES(pc)] : []));
}

const none = (items: readonly string[], max = 6) => (items.length ? listed(items, max) : 'aucune');

/** Les artefacts probables de transcription d'une partition. */
export function artefactsLine(events: readonly NoteEvent[], timeline: Timeline): string {
  const odd = unique(events.flatMap((event) => event.names.filter((name) => /(bb|##)-?\d/.test(name)).map((name) => `${name} m${event.bar}`)));
  const fast = speedsOf(events, timeline)
    .filter((speed) => speed.perSecond > IMPOSSIBLE_PER_SECOND)
    .sort((one, other) => other.perSecond - one.perSecond)
    .map((speed) => `m${speed.bar} ${speed.line.replace(/^p\d+/, '')} ${speed.perSecond.toFixed(1)}/s`);
  const facts = [
    `mesures anormalement chargées : ${none(denseBars(events))}`,
    `notes isolées très brèves (≤ triple croche, aucune attaque voisine à moins d'une noire) : ${none(unique(briefIsolated(events)), 8)}`,
    `figures au-delà de ${IMPOSSIBLE_PER_SECOND} attaques par seconde sur une portée : ${none(fast)}`,
    `graphies inhabituelles : ${none(odd)}`,
    `grappes de notes serrées (3 notes dans une tierce mineure) : ${none(clusters(events), 8)}`,
    `classes de hauteur quasi absentes (< 0,3 % de la durée, souvent des notes parasites) : ${none(rareClasses(events))}`,
  ];
  return `ARTEFACTS PROBABLES DE TRANSCRIPTION — ${facts.join(' ; ')}.`;
}

