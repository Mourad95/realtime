import { pitchClass } from './pitch';
import type { NoteEvent, Timeline } from './timeline';

/**
 * Les accords par temps (spec 2026-11-10-chopy-analyse-musicale §4.3), portés de `bancs/faits2.mjs` sans changer la
 * formule : notes pondérées par leur durée dans le temps, basse = note la plus grave, « ? » quand les notes étrangères
 * pèsent plus de 60 % des notes de l'accord. Seulement là où trois classes de hauteur au moins sonnent ensemble : une ou
 * deux s'écrivent `(C#+G#)`, une ligne seule n'a pas d'accords (D6).
 */
const CHORDS: readonly (readonly [string, readonly number[]])[] = [
  ['', [0, 4, 7]],
  ['m', [0, 3, 7]],
  ['7', [0, 4, 7, 10]],
  ['maj7', [0, 4, 7, 11]],
  ['m7', [0, 3, 7, 10]],
  ['°', [0, 3, 6]],
  ['°7', [0, 3, 6, 9]],
  ['ø7', [0, 3, 6, 10]],
  ['sus4', [0, 5, 7]],
  ['sus2', [0, 2, 7]],
  ['add9', [0, 2, 4, 7]],
  ['5', [0, 7]],
];

/** Le nom d'une classe de hauteur : celui du banc (`NAMES`, bémols sauf fa♯ et do♯), ou l'orthographe d'une tonalité estimée (roll). */
export type PitchClassName = (pc: number) => string;
export const BENCH_NAMES: PitchClassName = (pc) => ['C', 'C#', 'D', 'Eb', 'E', 'F', 'F#', 'G', 'Ab', 'A', 'Bb', 'B'][pc];

interface Candidate {
  score: number;
  label: string;
  root: number;
  inW: number;
  outW: number;
}

interface Sounding {
  weights: readonly number[];
  bass: number | null;
  name: PitchClassName;
}

function scored({ weights, bass, name }: Sounding, root: number, [quality, intervals]: (typeof CHORDS)[number]): Candidate {
  const tones = new Set(intervals.map((interval) => (root + interval) % 12));
  let [inW, outW] = [0, 0];
  weights.forEach((weight, pc) => {
    if (tones.has(pc)) inW += weight;
    else outW += weight;
  });
  const missing = intervals.filter((interval) => weights[(root + interval) % 12] === 0).length;
  const bonus = (bass === root ? 0.25 : 0) - (intervals.length === 2 ? 0.3 : 0) - (intervals.length === 4 ? 0.05 : 0);
  const score = inW - 1.3 * outW - 0.6 * missing * (inW / intervals.length) + bonus * inW;
  return { score, label: name(root) + quality, root, inW, outW };
}

function bestOf(sounding: Sounding): Candidate | null {
  let best: Candidate | null = null;
  for (let root = 0; root < 12; root += 1) {
    for (const chord of CHORDS) {
      const candidate = scored(sounding, root, chord);
      if (!best || candidate.score > best.score) best = candidate;
    }
  }
  return best;
}

/** Le meilleur accord pour un poids par classe de hauteur, `?` s'il est ambigu, `null` sans aucune note. */
export function chordOf(weights: readonly number[], bass: number | null, name: PitchClassName = BENCH_NAMES): string | null {
  if (!weights.some((weight) => weight > 0)) return null;
  const best = bestOf({ weights, bass, name });
  if (!best || best.outW > best.inW * 0.6) return '?';
  return best.label + (bass !== null && bass !== best.root ? `/${name(bass)}` : '');
}

/** L'unité d'un temps, en noires : la noire pointée d'un 6/8, 9/8 ou 12/8, sinon l'unité du dénominateur. */
const unitOf = ({ num, den }: { num: number; den: number }) => (den === 8 && num % 3 === 0 ? 1.5 : 4 / den);

function cellOf(events: readonly NoteEvent[], from: number, to: number, name: PitchClassName): string {
  const weights = Array.from({ length: 12 }, () => 0);
  let bass: number | null = null;
  for (const event of events) {
    const overlap = Math.min(to, event.t + event.d) - Math.max(from, event.t);
    if (overlap <= 0) continue;
    for (const pitch of event.pitches) {
      weights[pitchClass(pitch)] += overlap;
      if (bass === null || pitch < bass) bass = pitch;
    }
  }
  const present = weights.flatMap((weight, pc) => (weight > 0 ? [name(pc)] : []));
  if (present.length > 0 && present.length < 3) return `(${present.join('+')})`;
  return chordOf(weights, bass === null ? null : pitchClass(bass), name) ?? '—';
}

/** Les cellules d'une mesure, les répétitions comprimées (`C×2`). */
function barLine(timeline: Timeline, events: readonly NoteEvent[], bar: number, name: PitchClassName): string {
  const unit = unitOf(timeline.meter(bar));
  const start = timeline.barStart(bar);
  const units = Math.max(1, Math.round(timeline.barQuarters(bar) / unit));
  const cells: { cell: string; count: number }[] = [];
  for (let index = 0; index < units; index += 1) {
    const cell = cellOf(events, start + index * unit, start + (index + 1) * unit, name);
    const last = cells[cells.length - 1];
    if (last?.cell === cell) last.count += 1;
    else cells.push({ cell, count: 1 });
  }
  return `m${bar} ${cells.map(({ cell, count }) => (count > 1 ? `${cell}×${count}` : cell)).join(' ')}`;
}

export const SINGLE_LINE = 'ACCORDS — ligne seule, aucun accord écrit : toute harmonie est une interprétation de la mélodie, à présenter comme telle.';

const unitLabel = (timeline: Timeline, bar: number) => {
  const meter = timeline.meter(bar);
  if (unitOf(meter) === 1.5) return 'NOIRE POINTÉE';
  return meter.den === 4 ? 'TEMPS (noire)' : 'TEMPS';
};

/**
 * Le bloc ACCORDS. `single` : une seule partie tonale sans aucune note simultanée, dont toute harmonie serait devinée.
 * `events` : les notes des parties tonales seulement (la batterie n'a pas d'accords).
 */
export function chordsBlock(timeline: Timeline, events: readonly NoteEvent[], single: boolean, name: PitchClassName = BENCH_NAMES): string | null {
  if (single) return SINGLE_LINE;
  if (!timeline.bars || events.length === 0) return null;
  const lines: string[] = [];
  for (let bar = timeline.bars.from; bar <= timeline.bars.to; bar += 1) lines.push(barLine(timeline, events, bar, name));
  return `ACCORDS PAR ${unitLabel(timeline, timeline.bars.from)} — algorithme de reconnaissance (notes pondérées par la durée, basse = note la plus grave ; « ? » = ambigu, « — » = silence, « (C#+G#) » = une ou deux notes seulement, pas un accord ; ce sont des étiquettes de lecture, à vérifier sur les notes avant de les citer) :\n${lines.join(' | ')}`;
}
