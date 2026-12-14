import { chordsBlock } from './chords';
import { drumsBlock } from './drum-facts';
import { printedChordsBlock, type PrintedChord } from './printed-chords';
import { diatonic, estimateKey, fifthsOf, KEY_GAP, keyName, spell, type KeyEstimate, type Mode } from './key';
import { breathLine, compassLine, cutLine, leapLine, listed, loadedLine, momentsOf, speedLine, spanLine, unique, writtenName, type SpanKind } from './part-facts';
import { pitchClass } from './pitch';
import { BREATHING_TYPES, scoreRange } from './ranges';
import { tabLine, type TabInfo } from './tab-facts';
import { scoreTimeline, type NoteEvent, type ScoreEntry, type ScoreHeader, type Timeline } from './timeline';
import { artefactsLine, voicesLine } from './score-voices';

/**
 * Les faits de la partition (spec 2026-11-10-chopy-analyse-musicale §4.3), dans l'ordre du banc (`bancs/faits2.mjs`) :
 * fenêtre, tonalité, accords, parties, conduite des voix, artefacts. Les notes sont en hauteur réelle (§4.2, point 3),
 * orthographiées comme la partition les écrit.
 */
export interface ScoreFactsInput extends ScoreHeader {
  keyFifths: number;
  measureCount: number;
  parts: { name: string; type: string; transpose?: { chromatic: number; diatonic: number }; tab?: TabInfo | null }[];
  notes?: ScoreEntry[];
  notesWindow?: { fromMeasure: number; toMeasure: number };
  /** Les accords imprimés sur la partition (front `printedChords.ts`), absents quand l'utilisateur les masque. */
  harmonies?: PrintedChord[];
}

const noOctave = (name: string) => name.replace(/-?\d+$/, '');

/**
 * Les fondamentales des accords calculés, orthographiées selon l'armure, comme le roll (`roll-facts.ts`) : A# en
 * Fa♯ majeur, Bb en Fa majeur. Sans altération à l'armure, `spell` rend exactement les noms du banc (C# Eb F# Ab Bb).
 * Le mode tranche l'égalité comme le convertisseur (`_respell_root_for_key`) : G# en la mineur, Ab en do majeur.
 */
const chordNamer = (fifths: number, mode: Mode) => (pc: number) => noOctave(spell(60 + pc, fifths, mode));

/** Mineur seulement quand l'estimation, nette, retombe sur le mineur relatif de l'armure ; majeur sinon (noms du banc). */
function modeOf(fifths: number, events: readonly NoteEvent[]): Mode {
  const estimate = estimateKey(events);
  const top = estimate?.ranked[0];
  return top && !estimate.ambiguous && top.mode === 'minor' && fifthsOf(top) === fifths ? 'minor' : 'major';
}

/** La note la plus grave d'une mesure, orthographiée. */
function bassOf(events: readonly NoteEvent[], bar: number): string | null {
  let best: { pitch: number; name: string } | null = null;
  for (const event of events) {
    if (event.bar !== bar) continue;
    for (const pitch of event.pitches) if (!best || pitch < best.pitch) best = { pitch, name: writtenName(event, pitch) };
  }
  return best?.name ?? null;
}

const ranking = (estimate: KeyEstimate) => estimate.ranked.slice(0, 3).map((guess) => `${keyName(guess)} ${guess.r.toFixed(2)}`).join(', ');

export function verdict(estimate: KeyEstimate): string {
  return estimate.ambiguous
    ? `écart entre les deux premières sous ${KEY_GAP} : tonalité ambiguë, n'en nommer aucune comme certaine`
    : `la plus probable : ${keyName(estimate.ranked[0])}`;
}

function keyLine(input: ScoreFactsInput, events: readonly NoteEvent[], timeline: Timeline): string | null {
  const estimate = estimateKey(events);
  if (!estimate || !timeline.bars) return null;
  const major = pitchClass(input.keyFifths * 7);
  const minor = (major + 9) % 12;
  const lead = (minor + 11) % 12;
  const leads = unique(events.filter((event) => event.onsets.some((pitch) => pitchClass(pitch) === lead)).map((event) => `m${event.bar}`));
  const leadName = noOctave(spell(60 + lead, input.keyFifths, 'minor'));
  const signature = `armure : ${keyName({ tonic: major, mode: 'major' })} ou ${keyName({ tonic: minor, mode: 'minor' })}`;
  const estimated = `Estimation statistique (profil de Krumhansl-Kessler sur les notes envoyées, 1 = parfait) : ${ranking(estimate)} ; ${verdict(estimate)}`;
  const sensible = `Sensible de ${keyName({ tonic: minor, mode: 'minor' })} (${leadName}) : ${leads.length ? `${leads.length} mesure(s), dont ${listed(leads, 5)}` : 'aucune'}`;
  const bass = `Note la plus grave de la première mesure jouée : ${bassOf(events, timeline.bars.from)} ; de la dernière : ${bassOf(events, timeline.bars.to)}`;
  return `TONALITÉ — ${signature}. ${estimated}. ${sensible}. ${bass}.`;
}

/** Les notes hors armure, avec leurs mesures : celles dont la classe n'est pas dans la gamme de l'armure. */
function accidentalsLine(events: readonly NoteEvent[], fifths: number): string {
  const scale = diatonic(fifths);
  const out = events.flatMap((event) => event.onsets.filter((pitch) => !scale.has(pitchClass(pitch))).map((pitch) => `${writtenName(event, pitch)} m${event.bar}`));
  const shown = unique(out);
  return `  Notes hors armure : ${out.length}${shown.length ? ` (${listed(shown, 8)})` : ''}.`;
}

const spanKind = (type: string): SpanKind => {
  if (type === 'piano') return 'hand';
  return type === 'violin' || type === 'cbass' ? 'bow' : 'plain';
};

/** Les unités de `tempo.beatUnit` en français, pour le fait ; une unité inconnue reste telle quelle. */
const UNIT_FR: Readonly<Record<string, string>> = { whole: 'ronde', half: 'blanche', quarter: 'noire', eighth: 'croche', '16th': 'double croche', '32nd': 'triple croche' };

function tempoLabel({ tempo }: ScoreHeader): string {
  return `au tempo de l'en-tête, ${tempo.bpm} à la ${UNIT_FR[tempo.beatUnit] ?? tempo.beatUnit}${tempo.dotted ? ' pointée' : ''}`;
}

function partBlock(input: ScoreFactsInput, timeline: Timeline, index: number): string[] {
  const part = input.parts[index];
  const range = scoreRange(part.type, part.transpose);
  const label = `PARTIE ${index + 1} ${part.name} (${range?.name ?? part.type})`;
  const events = timeline.events.filter((event) => event.part === index + 1);
  if (part.type === 'drums') return events.length ? drumsBlock(label, events, timeline, new Set(events.map((event) => event.line))) : [`${label} : aucune note envoyée.`];
  const compass = compassLine(events, writtenName, range);
  if (!compass) return [`${label} : aucune note envoyée.`];
  const lines = new Set(events.map((event) => event.line));
  const moments = momentsOf(events, writtenName);
  const facts = [
    `${label} — ${compass}.`,
    accidentalsLine(events, input.keyFifths),
    loadedLine(events),
    speedLine(events, timeline, tempoLabel(input)),
    leapLine(moments, timeline),
    spanLine(moments, spanKind(part.type), lines.size),
    BREATHING_TYPES.has(part.type) ? breathLine(events, timeline) : null,
    tabLine(events, part.tab),
    cutLine(timeline, lines),
  ];
  return facts.filter((fact): fact is string => fact !== null);
}

/** La fenêtre envoyée quand le morceau dépasse le plafond (§4.2, point 2) : les faits ne portent que sur elle. */
function windowLine(input: ScoreFactsInput): string | null {
  const window = input.notesWindow;
  if (!window) return null;
  if (window.toMeasure < window.fromMeasure) return `FENÊTRE — aucune note envoyée : la mesure ${window.fromMeasure} dépasse seule le plafond, sur ${input.measureCount} : le dire, ne rien déduire des notes.`;
  return `FENÊTRE — faits calculés sur les mesures ${window.fromMeasure} à ${window.toMeasure} seulement, sur ${input.measureCount} : le dire si la question porte sur tout le morceau.`;
}

/** Une seule partie tonale sans aucune note simultanée : aucun accord écrit (D6). */
function singleLine(input: ScoreFactsInput, events: readonly NoteEvent[]): boolean {
  const parts = unique(events.map((event) => event.part));
  return parts.length === 1 && !events.some((event) => event.pitches.length > 1) && input.parts.filter((part) => part.type !== 'drums').length === 1;
}

export function scoreFacts(input: ScoreFactsInput): string {
  const timeline = scoreTimeline(input, input.notes ?? []);
  /** La batterie sort de la tonalité, des accords et des artefacts : ses coups n'ont pas de hauteur. */
  const events = timeline.events.filter((event) => event.piece === undefined);
  const blocks = [
    windowLine(input),
    keyLine(input, events, timeline),
    printedChordsBlock(input.harmonies, input.parts.map((part) => part.name)),
    events.length ? chordsBlock(timeline, events, singleLine(input, events), chordNamer(input.keyFifths, modeOf(input.keyFifths, events))) : null,
    ...input.parts.flatMap((_, index) => partBlock(input, timeline, index)),
    events.length ? voicesLine(input.parts, timeline) : null,
    events.length ? artefactsLine(events, timeline) : null,
  ];
  return blocks.filter((block): block is string => block !== null).join('\n');
}
