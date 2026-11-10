import { chordsBlock, type PitchClassName } from './chords';
import { estimateKey, fifthsOf, keyName, spell, type KeyGuess } from './key';
import { breathLine, compassLine, cutLine, leapLine, listed, loadedLine, median, momentsOf, onsetsByBar, speedLine, spanLine, unique, writtenName, type Namer } from './part-facts';
import { pitchClass } from './pitch';
import { breathingProgram, rollRange } from './ranges';
import { dynamicsLine, rollArtefactsLine } from './roll-dynamics';
import { verdict } from './facts';
import { rollTimeline, type NoteEvent, type RollEntry, type RollHeader, type Timeline } from './timeline';

/**
 * Les faits du roll (spec 2026-11-10-chopy-analyse-musicale §4.2 bis). Un MIDI n'a ni armure, ni orthographe, ni portée,
 * ni voix : la tonalité est estimée et les notes réorthographiées selon elle quand elle est nette (sinon les dièses du
 * MIDI restent), l'écart des notes simultanées remplace les mains, la dynamique vient des vélocités, et la conduite des
 * voix n'est pas calculée (D6).
 */
export interface RollFactsInput extends RollHeader {
  bars: number;
  tracks: { name: string; instrument: string; muted?: boolean }[];
  notes?: RollEntry[];
  notesWindow?: { fromBar: number; toBar: number };
}

const SHARPS: PitchClassName = (pc) => ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'][pc];
const noOctave = (name: string) => name.replace(/-?\d+$/, '');

interface Spelling {
  /** La tonalité nommée, `null` si elle est ambiguë ou sans note tonale. */
  key: KeyGuess | null;
  note: Namer;
  pitchClass: PitchClassName;
}

function spellingOf(key: KeyGuess | null): Spelling {
  if (!key) return { key, note: writtenName, pitchClass: SHARPS };
  const fifths = fifthsOf(key);
  return { key, note: (_, pitch) => spell(pitch, fifths, key.mode), pitchClass: (pc) => noOctave(spell(60 + pc, fifths, key.mode)) };
}

function keyLine(tonal: readonly NoteEvent[]): { line: string | null; spelling: Spelling } {
  const estimate = estimateKey(tonal);
  if (!estimate) return { line: null, spelling: spellingOf(null) };
  const key = estimate.ambiguous ? null : estimate.ranked[0];
  const ranking = estimate.ranked.slice(0, 3).map((guess) => `${keyName(guess)} ${guess.r.toFixed(2)}`).join(', ');
  const spelled = key ? `Les notes des faits sont orthographiées selon ${keyName(key)}.` : 'Les notes des faits gardent les dièses du MIDI.';
  const line = `TONALITÉ ESTIMÉE — un MIDI n'a pas d'armure, la tonalité ne se lit pas, elle s'estime. Estimation statistique (profil de Krumhansl-Kessler sur les notes des pistes mélodiques, 1 = parfait) : ${ranking} ; ${verdict(estimate)}. ${spelled}`;
  return { line, spelling: spellingOf(key) };
}

/** La gamme de la tonalité estimée ; en mineur, la sixte et la sensible élevées en font partie. */
function scaleOf({ tonic, mode }: KeyGuess): Set<number> {
  const steps = mode === 'major' ? [0, 2, 4, 5, 7, 9, 11] : [0, 2, 3, 5, 7, 8, 9, 10, 11];
  return new Set(steps.map((step) => (tonic + step) % 12));
}

function outOfKeyLine(events: readonly NoteEvent[], spelling: Spelling): string | null {
  if (!spelling.key) return null;
  const scale = scaleOf(spelling.key);
  const out = events.flatMap((event) => event.onsets.filter((pitch) => !scale.has(pitchClass(pitch))).map((pitch) => `${spelling.note(event, pitch)} m${event.bar}`));
  const shown = unique(out);
  const minor = spelling.key.mode === 'minor' ? ', sixte et sensible élevées comprises dans la gamme' : '';
  return `  Notes hors tonalité estimée (${keyName(spelling.key)}${minor}) : ${out.length}${shown.length ? ` (${listed(shown, 8)})` : ''}.`;
}

/**
 * Le MIDI donne une note par événement ; la partition, une attaque par voix et par temps. Fondre les notes d'un même
 * instant d'une piste rend la vitesse et les notes isolées comparables d'une surface à l'autre (un accord = une attaque).
 */
function attacksOf(events: readonly NoteEvent[]): NoteEvent[] {
  const merged = new Map<string, NoteEvent>();
  for (const event of events) {
    const key = `${event.line}|${event.t}`;
    const same = merged.get(key);
    if (!same) merged.set(key, { ...event, pitches: [...event.pitches], onsets: [...event.onsets], names: [...event.names] });
    else {
      same.pitches.push(...event.pitches);
      same.onsets.push(...event.onsets);
      same.names.push(...event.names);
      same.d = Math.max(same.d, event.d);
    }
  }
  return [...merged.values()];
}

function tempoLabel(header: RollHeader): string {
  const tempos = unique(header.tempos.filter((tempo) => tempo.bpm > 0).map((tempo) => tempo.bpm));
  if (tempos.length === 1) return `au tempo du fichier, ${tempos[0]} à la noire`;
  return `au tempo de chaque mesure, ${tempos.length} tempos dans le fichier`;
}

function drumsBlock(label: string, events: readonly NoteEvent[], timeline: Timeline, lines: ReadonlySet<string>): string[] {
  const counts = new Map<string, number>();
  for (const event of events) counts.set(event.names[0], (counts.get(event.names[0]) ?? 0) + 1);
  const pieces = [...counts].sort((one, other) => other[1] - one[1]).map(([piece, count]) => `${piece} ${count}`);
  const perBar = [...onsetsByBar(events)].sort((one, other) => other[1] - one[1] || one[0] - other[0]);
  const loaded = perBar.slice(0, 4).map(([bar, count]) => `m${bar} (${count})`);
  const density = `densité : médiane ${median(perBar.map(([, count]) => count))} coups par mesure jouée, mesures les plus chargées : ${loaded.join(', ')}`;
  const facts = [`${label} — batterie : ${events.length} coup(s) ; pièces jouées : ${listed(pieces, 12)} ; ${density}. Ni tonalité, ni accord, ni tessiture.`, cutLine(timeline, lines)];
  return facts.filter((fact): fact is string => fact !== null);
}

interface TrackFacts {
  input: RollFactsInput;
  timeline: Timeline;
  spelling: Spelling;
}

function trackBlock({ input, timeline, spelling }: TrackFacts, index: number): string[] {
  const track = input.tracks[index];
  const range = rollRange(track.instrument);
  const drums = track.instrument === 'drums';
  const label = `PISTE ${index + 1} ${track.name} (${drums ? 'batterie' : (range?.name ?? track.instrument)})${track.muted ? ', muette' : ''}`;
  const events = timeline.events.filter((event) => event.part === index + 1);
  const lines = new Set([`t${index + 1}`]);
  if (!events.length) return [`${label} : aucune note envoyée.`];
  if (drums) return drumsBlock(label, events, timeline, lines);
  const moments = momentsOf(events, spelling.note);
  const facts = [
    `${label} — ${compassLine(events, spelling.note, range)}.`,
    outOfKeyLine(events, spelling),
    loadedLine(events),
    speedLine(attacksOf(events), timeline, tempoLabel(input)),
    leapLine(moments, timeline),
    spanLine(moments, 'plain', 1),
    breathingProgram(track.instrument) ? breathLine(events, timeline) : null,
    dynamicsLine(events),
    cutLine(timeline, lines),
  ];
  return facts.filter((fact): fact is string => fact !== null);
}

function windowLine(input: RollFactsInput): string | null {
  const window = input.notesWindow;
  if (!window) return null;
  if (window.toBar < window.fromBar) return `FENÊTRE — aucune note envoyée : la mesure ${window.fromBar} dépasse seule le plafond, sur ${input.bars} : le dire, ne rien déduire des notes.`;
  return `FENÊTRE — faits calculés sur les mesures ${window.fromBar} à ${window.toBar} seulement, sur ${input.bars} : le dire si la question porte sur tout le morceau.`;
}

/** Une seule piste mélodique sans deux notes au même instant : aucun accord joué, toute harmonie serait devinée (D6). */
function singleLine(tonal: readonly NoteEvent[]): boolean {
  if (unique(tonal.map((event) => event.line)).length !== 1) return false;
  return unique(tonal.map((event) => event.t)).length === tonal.length;
}

export function rollFacts(input: RollFactsInput): string {
  const timeline = rollTimeline(input, input.notes ?? []);
  const drums = new Set(input.tracks.flatMap((track, index) => (track.instrument === 'drums' ? [index + 1] : [])));
  const tonal = timeline.events.filter((event) => !drums.has(event.part) && event.pitches.length > 0);
  const { line, spelling } = keyLine(tonal);
  const blocks = [
    windowLine(input),
    line,
    tonal.length ? chordsBlock(timeline, tonal, singleLine(tonal), spelling.pitchClass) : null,
    ...input.tracks.flatMap((_, index) => trackBlock({ input, timeline, spelling }, index)),
    timeline.events.length ? rollArtefactsLine(timeline.events, attacksOf(tonal)) : null,
  ];
  return blocks.filter((block): block is string => block !== null).join('\n');
}
