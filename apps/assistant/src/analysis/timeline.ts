import { readBar, type BarHit } from './read-bar';
import { readRollBar } from './read-roll-bar';

/**
 * La chronologie des notes envoyées, commune aux deux surfaces : chaque attaque devient un événement daté en noires
 * depuis le début du morceau. Les faits (`facts.ts`) ne lisent que cette forme, jamais la notation.
 */
export interface NoteEvent {
  /** La partie (partition) ou la piste (roll), en base 1. */
  part: number;
  /** La portée d'une partie (`p1s2`) ou la piste du roll (`t3`) : la ligne où se lisent sauts et accords. */
  line: string;
  bar: number;
  /** Début et durée, en noires. */
  t: number;
  d: number;
  pitches: number[];
  /** Les hauteurs attaquées ici : sans les notes liées depuis l'événement précédent. */
  onsets: number[];
  /** L'orthographe de la partition, ou le nom MIDI du roll. */
  names: string[];
  /** La vélocité MIDI (roll seulement). */
  velocity?: number;
  /** L'élément de batterie (`kick`, `gm57` hors du kit de la partition) : un coup, sans hauteur. */
  piece?: string;
  /** Les marques d'un coup de batterie de la partition (`accent`, `ghost`, `flam`, `roll`). */
  marks?: string[];
  /** La corde de chaque hauteur d'une partie en tablature (`null` : note sans corde), dans l'ordre de `pitches`. */
  strings?: (number | null)[];
}

export interface Timeline {
  events: NoteEvent[];
  /** Les mesures coupées au plafond (` …`), par ligne : leurs faits sont incomplets. */
  cut: { line: string; bar: number }[];
  /** Les mesures que les notes couvrent, la première et la dernière. */
  bars: { from: number; to: number } | null;
  /** Durée d'une mesure et d'une noire, par mesure. */
  barQuarters: (bar: number) => number;
  secondsPerQuarter: (bar: number) => number | null;
  /** Le chiffrage d'une mesure, son début en noires, et la mesure d'un instant. */
  meter: (bar: number) => { num: number; den: number };
  barStart: (bar: number) => number;
  barAt: (t: number) => number;
}

/** Les unités de temps de l'en-tête (`tempo.beatUnit`), en noires. */
const UNIT_QUARTERS: Record<string, number> = { whole: 4, half: 2, quarter: 1, eighth: 0.5, '16th': 0.25, '32nd': 0.125 };

export interface ScoreHeader {
  time: { beats: number; beatType: number };
  tempo: { bpm: number; beatUnit: string; dotted: boolean };
}

export interface ScoreEntry {
  measure: number;
  part: number;
  staff: number;
  text: string;
}

/** Secondes par noire, ou `null` si le tempo ne se lit pas (unité inconnue, tempo nul). */
export function scoreSecondsPerQuarter({ tempo }: ScoreHeader): number | null {
  const unit = UNIT_QUARTERS[tempo.beatUnit];
  if (!unit || tempo.bpm <= 0) return null;
  return 60 / (tempo.bpm * unit * (tempo.dotted ? 1.5 : 1));
}

/** Les liaisons en attente d'une ligne : une note liée ne compte pas comme une attaque à sa suite. */
function onsetsOf(pitches: number[], pending: Set<number>): number[] {
  const onsets = pitches.filter((pitch) => !pending.has(pitch));
  for (const pitch of pitches) pending.delete(pitch);
  return onsets;
}

interface ScoreState {
  events: NoteEvent[];
  cut: Timeline['cut'];
  ties: Map<string, Set<number>>;
  /**
   * Les coups de batterie liés en attente, par ligne : l'élément et l'instant de fin de la liaison, en noires. La suite
   * d'une liaison est la frappe du même élément qui commence à cette fin ; l'index de voix de `read-bar.ts` (rang dans le
   * découpage par `+`) ne désigne pas une voix stable d'une attaque à l'autre.
   */
  drumTies: Map<string, DrumTie[]>;
  beatQ: number;
  barQ: number;
}

/** Les attaques d'une mesure d'une portée : une par voix et par temps, les liaisons suivies d'une mesure à l'autre. */
function readEntry(state: ScoreState, entry: ScoreEntry): void {
  const read = readBar(entry.text);
  if (!read) return;
  const line = `p${entry.part}s${entry.staff}`;
  if (read.cut) state.cut.push({ line, bar: entry.measure });
  const pending = state.ties.get(line) ?? new Set<number>();
  state.ties.set(line, pending);
  const voices = new Map<string, typeof read.notes>();
  for (const note of read.notes) voices.set(`${note.beat}|${note.voice}`, [...(voices.get(`${note.beat}|${note.voice}`) ?? []), note]);
  for (const notes of voices.values()) {
    const pitches = notes.map((note) => note.pitch);
    const t = (entry.measure - 1) * state.barQ + (notes[0].beat - 1) * state.beatQ;
    const event: NoteEvent = { part: entry.part, line, bar: entry.measure, t, d: notes[0].duration, pitches, onsets: onsetsOf(pitches, pending), names: notes.map((note) => note.name) };
    if (notes.some((note) => note.string !== undefined)) event.strings = notes.map((note) => note.string ?? null);
    state.events.push(event);
    for (const note of notes) if (note.tied) pending.add(note.pitch);
  }
  readHits(state, entry, line, read.hits);
}

interface DrumTie {
  piece: string;
  /** La mesure de la frappe liée et l'instant de fin de la liaison, en noires. */
  bar: number;
  end: number;
}

/**
 * L'écart admis entre la fin d'une liaison et l'attaque de sa suite, en noires. Le front écrit la durée à 2 décimales et
 * le temps à 3 (`hub/front` `barNotation.ts`, `durationText` et `beatOf`) : une croche de triolet liée finit à 0,33 et
 * sa suite commence à 0,333. La plus petite valeur écrite, la triple croche, vaut 0,125 noire.
 */
const TIE_SLACK = 0.02;

/**
 * Retire la liaison que cette frappe prolonge, s'il y en a une : la frappe du même élément qui commence à sa fin, ou, au
 * premier temps de la mesure suivante, une liaison restée ouverte. La fin se calcule sur une mesure de longueur nominale :
 * une anacrouse, plus courte (`hub/front` `placement.ts`, `regularGrid`), met sa suite au temps 1 de la mesure 2 sans que
 * les instants coïncident. Une liaison plus ancienne que la mesure précédente n'a plus de suite possible : elle tombe.
 */
function takeTie(pending: DrumTie[], hit: BarHit, bar: number, t: number): boolean {
  for (let index = pending.length - 1; index >= 0; index -= 1) if (pending[index].bar < bar - 1) pending.splice(index, 1);
  const continues = (tie: DrumTie) => Math.abs(tie.end - t) < TIE_SLACK || (tie.bar === bar - 1 && hit.beat === 1 && tie.end <= t);
  const index = pending.findIndex((tie) => tie.piece === hit.piece && continues(tie));
  if (index >= 0) pending.splice(index, 1);
  return index >= 0;
}

/** Un événement par coup de batterie, comme le roll : sans hauteur, l'élément en nom ; la suite d'une liaison n'est pas un coup. */
function readHits(state: ScoreState, entry: ScoreEntry, line: string, hits: readonly BarHit[]): void {
  const pending = state.drumTies.get(line) ?? [];
  state.drumTies.set(line, pending);
  for (const hit of hits) {
    const t = (entry.measure - 1) * state.barQ + (hit.beat - 1) * state.beatQ;
    const held = takeTie(pending, hit, entry.measure, t);
    if (hit.tied) pending.push({ piece: hit.piece, bar: entry.measure, end: t + hit.duration });
    if (held) continue;
    const event: NoteEvent = { part: entry.part, line, bar: entry.measure, t, d: hit.duration, pitches: [], onsets: [], names: [hit.piece], piece: hit.piece };
    if (hit.marks.length) event.marks = hit.marks;
    state.events.push(event);
  }
}

export function scoreTimeline(header: ScoreHeader, entries: readonly ScoreEntry[]): Timeline {
  const meter = { num: Math.max(header.time.beats, 1), den: header.time.beatType > 0 ? header.time.beatType : 4 };
  const beatQ = 4 / meter.den;
  const barQ = meter.num * beatQ;
  const state: ScoreState = { events: [], cut: [], ties: new Map(), drumTies: new Map(), beatQ, barQ };
  const sorted = [...entries].sort((one, other) => one.measure - other.measure || one.part - other.part || one.staff - other.staff);
  for (const entry of sorted) readEntry(state, entry);
  const seconds = scoreSecondsPerQuarter(header);
  return {
    events: state.events,
    cut: state.cut,
    bars: spanOf(entries.map((entry) => entry.measure)),
    barQuarters: () => barQ,
    secondsPerQuarter: () => seconds,
    meter: () => meter,
    barStart: (bar) => (bar - 1) * barQ,
    barAt: (t) => Math.floor(t / barQ + 1e-9) + 1,
  };
}

const spanOf = (bars: number[]): Timeline['bars'] => (bars.length ? { from: Math.min(...bars), to: Math.max(...bars) } : null);

export interface RollHeader {
  meters: { bar: number; num: number; den: number }[];
  tempos: { bar: number; bpm: number }[];
}

export interface RollEntry {
  track: number;
  bar: number;
  text: string;
}

/** La dernière valeur posée au plus tard à la mesure `bar` (métriques et tempos du roll sont triés par mesure). */
const at = <T extends { bar: number }>(list: readonly T[], bar: number): T | undefined => list.findLast((item) => item.bar <= bar);

const meterAt = (meters: RollHeader['meters'], bar: number) => {
  const meter = at(meters, bar);
  return meter && meter.num > 0 && meter.den > 0 ? { num: meter.num, den: meter.den } : { num: 4, den: 4 };
};

/** Le début de chaque mesure du roll, en noires, d'après ses métriques (4/4 avant la première). */
function rollStarts(meters: RollHeader['meters'], last: number): number[] {
  const starts = [0, 0];
  for (let bar = 1; bar <= last; bar += 1) {
    const meter = meterAt(meters, bar);
    starts.push(starts[bar] + (meter.num * 4) / meter.den);
  }
  return starts;
}

export function rollTimeline(header: RollHeader, entries: readonly RollEntry[]): Timeline {
  const last = Math.max(0, ...entries.map((entry) => entry.bar));
  const starts = rollStarts(header.meters, last);
  const quarter = (bar: number) => 4 / meterAt(header.meters, bar).den;
  const events: NoteEvent[] = [];
  const cut: Timeline['cut'] = [];
  for (const entry of entries) {
    const read = readRollBar(entry.text);
    if (!read) continue;
    const line = `t${entry.track}`;
    if (read.cut) cut.push({ line, bar: entry.bar });
    const unit = quarter(entry.bar);
    for (const note of read.notes) {
      const pitches = note.pitch === null ? [] : [note.pitch];
      const event: NoteEvent = { part: entry.track, line, bar: entry.bar, t: starts[entry.bar] + (note.beat - 1) * unit, d: note.duration * unit, pitches, onsets: pitches, names: [note.name] };
      if (note.velocity !== undefined) event.velocity = note.velocity;
      if (note.piece) event.piece = note.piece;
      events.push(event);
    }
  }
  /** Le tempo MIDI se compte à la noire (`rollContext.ts` arrondit les BPM du fichier). */
  const seconds = (bar: number) => {
    const bpm = at(header.tempos, bar)?.bpm ?? 0;
    return bpm > 0 ? 60 / bpm : null;
  };
  const barQuarters = (bar: number) => (starts[bar + 1] ?? 0) - (starts[bar] ?? 0) || 4;
  return {
    events,
    cut,
    bars: spanOf(entries.map((entry) => entry.bar)),
    barQuarters,
    secondsPerQuarter: seconds,
    meter: (bar) => meterAt(header.meters, bar),
    barStart: (bar) => starts[bar] ?? starts[starts.length - 1] + (bar - starts.length + 1) * 4,
    barAt: (t) => barOf(starts, t),
  };
}

/** La mesure qui contient l'instant `t` ; au-delà de la dernière, des mesures de 4/4. */
function barOf(starts: readonly number[], t: number): number {
  const last = starts.length - 2;
  const end = starts[last + 1];
  if (t >= end - 1e-9) return last + 1 + Math.floor((t - end) / 4 + 1e-9);
  for (let bar = last; bar >= 1; bar -= 1) if (starts[bar] <= t + 1e-9) return bar;
  return 1;
}
