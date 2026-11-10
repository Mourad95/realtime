import { BENCH_NAMES } from './chords';
import { pitchClass } from './pitch';
import type { Range } from './ranges';
import type { NoteEvent, Timeline } from './timeline';

/**
 * Les faits d'une partie ou d'une piste (spec 2026-11-10-chopy-analyse-musicale §4.3, §4.2 bis), portés de
 * `bancs/faits2.mjs` : tessiture, mesures chargées, vitesse, sauts, notes simultanées, souffle. Chaque ligne est une
 * phrase française compacte ; un fait que le code ne sait pas calculer (tempo illisible, aucune note) est absent (D6).
 */

/** Le nom d'une hauteur dans un fait : l'orthographe de la partition, ou celle de la tonalité estimée du roll. */
export type Namer = (event: NoteEvent, pitch: number) => string;

/** Un nom neutre (`Eb3`, `F#4`), celui du banc : pour les limites de tessiture et à défaut d'orthographe. */
export const plainName = (midi: number): string => `${BENCH_NAMES(pitchClass(midi))}${Math.floor(midi / 12) - 1}`;

/** L'orthographe de la partition : le nom que porte la note dans la notation envoyée. */
export const writtenName: Namer = (event, pitch) => event.names[event.pitches.indexOf(pitch)] ?? plainName(pitch);

export const unique = <T>(items: readonly T[]): T[] => [...new Set(items)];

/** Les premiers éléments d'une liste, `…` s'il en reste. */
export const listed = (items: readonly string[], max = 6): string => (items.length > max ? `${items.slice(0, max).join(', ')}, …` : items.join(', '));

export function median(values: readonly number[]): number {
  const sorted = [...values].sort((one, other) => one - other);
  return sorted[Math.floor(sorted.length / 2)] ?? 0;
}

const fixed = (value: number) => value.toFixed(1);
const attacked = (events: readonly NoteEvent[]) => events.filter((event) => event.onsets.length > 0);

interface Placed {
  pitch: number;
  bar: number;
  name: string;
}

const placedOf = (events: readonly NoteEvent[], name: Namer): Placed[] => events.flatMap((event) => event.pitches.map((pitch) => ({ pitch, bar: event.bar, name: name(event, pitch) })));

const FEMININE = /^(flûte|guitare|basse|contrebasse|trompette)/;
const of = (range: Range) => `${FEMININE.test(range.name) ? 'de la' : 'du'} ${range.name}`;

function outside(note: Placed, range: Range): string | null {
  if (note.pitch < range.low) return `${note.name} m${note.bar}, ${range.low - note.pitch} demi-ton(s) sous ${plainName(range.low)}`;
  if (range.high !== null && note.pitch > range.high) return `${note.name} m${note.bar}, ${note.pitch - range.high} demi-ton(s) au-dessus de ${plainName(range.high)}`;
  return null;
}

/** Le verdict de tessiture, seulement pour une entrée sourcée de `ranges.ts` ; l'écart en demi-tons (§4.3). */
function rangeVerdict(notes: readonly Placed[], range: Range): string {
  const out = unique(notes.flatMap((note) => outside(note, range) ?? []));
  const limits = `${plainName(range.low)}-${range.high === null ? '(plafond sans source, seul le grave est vérifié)' : plainName(range.high)}`;
  const verdict = out.length ? `${out.length} note(s) hors étendue (${listed(out)})` : "tout est dans l'étendue";
  return ` ; étendue ${of(range)} ${limits} : ${verdict}${range.note ? ` ; repère : ${range.note}` : ''}`;
}

/** Nombre de notes, plus grave et plus aiguë avec leur mesure, et le verdict de tessiture quand il est sourcé. */
export function compassLine(events: readonly NoteEvent[], name: Namer, range: Range | null): string | null {
  const notes = placedOf(events, name);
  if (!notes.length) return null;
  const low = notes.reduce((one, other) => (other.pitch < one.pitch ? other : one));
  const high = notes.reduce((one, other) => (other.pitch > one.pitch ? other : one));
  const count = events.reduce((total, event) => total + event.onsets.length, 0);
  return `${count} attaque(s) ; plus grave ${low.name} (m${low.bar}), plus aiguë ${high.name} (m${high.bar})${range ? rangeVerdict(notes, range) : ''}`;
}

/** Attaques par mesure, toutes lignes de la partie confondues. */
export function onsetsByBar(events: readonly NoteEvent[]): Map<number, number> {
  const counts = new Map<number, number>();
  for (const event of events) counts.set(event.bar, (counts.get(event.bar) ?? 0) + event.onsets.length);
  return counts;
}

export function loadedLine(events: readonly NoteEvent[]): string | null {
  const ranked = [...onsetsByBar(events)].filter(([, count]) => count > 0).sort((one, other) => other[1] - one[1] || one[0] - other[0]);
  if (!ranked.length) return null;
  return `  Mesures les plus chargées : ${ranked.slice(0, 3).map(([bar, count]) => `m${bar} (${count} attaques)`).join(', ')} ; médiane ${median(ranked.map(([, count]) => count))} par mesure jouée.`;
}

interface Speed {
  line: string;
  bar: number;
  perSecond: number;
}

/** Attaques par seconde, par mesure et par ligne, au tempo de la mesure ; vide si le tempo ne se lit pas. */
export function speedsOf(events: readonly NoteEvent[], timeline: Timeline): Speed[] {
  const counts = new Map<string, { line: string; bar: number; count: number }>();
  for (const event of attacked(events)) {
    const key = `${event.line}|${event.bar}`;
    const entry = counts.get(key) ?? { line: event.line, bar: event.bar, count: 0 };
    entry.count += 1;
    counts.set(key, entry);
  }
  return [...counts.values()].flatMap(({ line, bar, count }) => {
    const seconds = timeline.secondsPerQuarter(bar);
    return seconds ? [{ line, bar, perSecond: count / (timeline.barQuarters(bar) * seconds) }] : [];
  });
}

/** La ligne dans un fait : la portée (`s2`) quand la partie en a plusieurs, rien sinon. */
const staffOf = (line: string, lines: number) => (lines > 1 ? ` ${line.replace(/^p\d+/, '')}` : '');

export function speedLine(events: readonly NoteEvent[], timeline: Timeline, tempo: string): string | null {
  const speeds = speedsOf(events, timeline).sort((one, other) => other.perSecond - one.perSecond);
  if (!speeds.length) return null;
  const lines = unique(events.map((event) => event.line)).length;
  const fastest = speeds.slice(0, 6).map((speed) => `m${speed.bar}${staffOf(speed.line, lines)} ${fixed(speed.perSecond)}/s`);
  return `  Vitesse (attaques par seconde, ${tempo}) : maximum ${fixed(speeds[0].perSecond)}, médiane ${fixed(median(speeds.map((speed) => speed.perSecond)))} ; mesures les plus rapides : ${fastest.join(', ')}.`;
}

interface Moment {
  t: number;
  bar: number;
  line: string;
  pitches: { pitch: number; name: string }[];
}

/** Les attaques d'une ligne regroupées par instant : les voix d'une portée y forment un accord de la main. */
export function momentsOf(events: readonly NoteEvent[], name: Namer): Moment[] {
  const moments = new Map<string, Moment>();
  for (const event of attacked(events)) {
    const key = `${event.line}|${event.t}`;
    const moment = moments.get(key) ?? { t: event.t, bar: event.bar, line: event.line, pitches: [] };
    moment.pitches.push(...event.pitches.map((pitch) => ({ pitch, name: name(event, pitch) })));
    moments.set(key, moment);
  }
  return [...moments.values()].sort((one, other) => one.line.localeCompare(other.line) || one.t - other.t);
}

const top = (moment: Moment) => moment.pitches.reduce((one, other) => (other.pitch > one.pitch ? other : one));

interface Leap {
  bar: number;
  interval: number;
  from: string;
  to: string;
  seconds: number;
}

/** Les sauts d'une octave au moins entre deux attaques successives de la voix supérieure d'une même ligne. */
function leapsOf(moments: readonly Moment[], timeline: Timeline): Leap[] {
  const leaps: Leap[] = [];
  for (let index = 1; index < moments.length; index += 1) {
    const [before, after] = [moments[index - 1], moments[index]];
    if (before.line !== after.line) continue;
    const [from, to] = [top(before), top(after)];
    const interval = Math.abs(to.pitch - from.pitch);
    const seconds = (after.t - before.t) * (timeline.secondsPerQuarter(after.bar) ?? 0);
    if (interval >= 12) leaps.push({ bar: after.bar, interval, from: from.name, to: to.name, seconds });
  }
  return leaps;
}

/** Classés comme au banc : le plus grand saut dans le moins de temps d'abord. */
export function leapLine(moments: readonly Moment[], timeline: Timeline): string {
  const leaps = leapsOf(moments, timeline).sort((one, other) => other.interval / Math.max(other.seconds, 0.05) - one.interval / Math.max(one.seconds, 0.05));
  const shown = leaps.slice(0, 6).map((leap) => `m${leap.bar} ${leap.from}→${leap.to} (${leap.interval} demi-tons en ${leap.seconds.toFixed(2)} s)`);
  return `  Grands sauts (≥ octave, voix supérieure, classés par saut et rapidité) : ${leaps.length}${shown.length ? ` ; ${shown.join(', ')}` : ''}.`;
}

/** Comment lire l'écart d'un accord : la main au piano, l'archet aux cordes frottées, rien de plus ailleurs (D6). */
export type SpanKind = 'hand' | 'bow' | 'plain';

const SPAN_LABEL: Record<SpanKind, { title: string; wide: number; verdict: string }> = {
  hand: { title: 'Accords dans une même main', wide: 12, verdict: 'écarts > octave dans une même main (difficile, souvent à arpéger)' },
  bow: { title: 'Doubles cordes', wide: 7, verdict: 'écarts > quinte (double corde délicate)' },
  plain: { title: 'Notes simultanées', wide: 12, verdict: 'écarts > octave' },
};

export function spanLine(moments: readonly Moment[], kind: SpanKind, lines: number): string | null {
  const chords = moments.filter((moment) => moment.pitches.length > 1);
  if (!chords.length) return null;
  const label = SPAN_LABEL[kind];
  const spans = chords.map((moment) => {
    const pitches = moment.pitches.map(({ pitch }) => pitch);
    return { at: `m${moment.bar}${staffOf(moment.line, lines)}`, interval: Math.max(...pitches) - Math.min(...pitches), size: unique(pitches).length };
  });
  const wide = spans.filter((span) => span.interval > label.wide).sort((one, other) => other.interval - one.interval);
  const shown = wide.length ? ` (${listed(wide.map((span) => `${span.at} ${span.interval} demi-tons`))})` : '';
  return `  ${label.title} : ${chords.length} ; plus gros accord ${Math.max(...spans.map((span) => span.size))} notes ; ${label.verdict} : ${wide.length}${shown}.`;
}

/** Souffle : les plus longues phrases sans silence d'au moins une croche (`faits2.mjs`). */
export function breathLine(events: readonly NoteEvent[], timeline: Timeline): string | null {
  const sorted = attacked(events).sort((one, other) => one.t - other.t);
  if (!sorted.length) return null;
  const phrases: { from: number; to: number; seconds: number }[] = [];
  let [start, end] = [sorted[0], sorted[0].t + sorted[0].d];
  const close = () => phrases.push({ from: start.bar, to: timeline.barAt(end - 1e-6), seconds: (end - start.t) * (timeline.secondsPerQuarter(start.bar) ?? 0) });
  for (const event of sorted.slice(1)) {
    if (event.t - end >= 0.5) {
      close();
      start = event;
    }
    end = Math.max(end, event.t + event.d);
  }
  close();
  if (!timeline.secondsPerQuarter(sorted[0].bar)) return null;
  phrases.sort((one, other) => other.seconds - one.seconds);
  return `  Souffle : plus longues phrases sans silence ≥ croche : ${phrases.slice(0, 4).map((phrase) => `m${phrase.from}-${phrase.to} ${fixed(phrase.seconds)} s`).join(', ')}.`;
}

/** Les mesures coupées au plafond de la notation : leurs faits sont incomplets (D6). */
export function cutLine(timeline: Timeline, lines: ReadonlySet<string>): string | null {
  const bars = unique(timeline.cut.filter((cut) => lines.has(cut.line)).map((cut) => `m${cut.bar}`));
  return bars.length ? `  Incomplet : mesure(s) coupée(s) au plafond de la notation, notes au-delà non lues : ${listed(bars, 8)}.` : null;
}
