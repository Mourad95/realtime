import { cutLine, listed, median, unique } from './part-facts';
import type { NoteEvent, Timeline } from './timeline';

/**
 * Les faits d'une batterie, partition et roll : un coup par événement, son élément du kit en nom, sans hauteur. La
 * partition écrit `gm<midi>` un élément hors du kit (`hub/front` `drumCodeOf`, spec 2026-11-17-chopy-batterie-tablature) :
 * ces faits le nomment par la table de percussion General MIDI Level 1 (notes 35 à 81, MMA « General MIDI System Level 1 »,
 * Percussion Key Map). Les noms des notes 35 à 57, 59, 63 et 64 sont aussi ceux des `<instrument-name>` des fixtures
 * MusicXML de `hub/front` (relevé du 2026-11-17) ; une note hors de la table reste `gm<midi>`.
 */
const GM_PERCUSSION: readonly string[] = [
  'Acoustic Bass Drum',
  'Bass Drum 1',
  'Side Stick',
  'Acoustic Snare',
  'Hand Clap',
  'Electric Snare',
  'Low Floor Tom',
  'Closed Hi-Hat',
  'High Floor Tom',
  'Pedal Hi-Hat',
  'Low Tom',
  'Open Hi-Hat',
  'Low-Mid Tom',
  'Hi-Mid Tom',
  'Crash Cymbal 1',
  'High Tom',
  'Ride Cymbal 1',
  'Chinese Cymbal',
  'Ride Bell',
  'Tambourine',
  'Splash Cymbal',
  'Cowbell',
  'Crash Cymbal 2',
  'Vibraslap',
  'Ride Cymbal 2',
  'Hi Bongo',
  'Low Bongo',
  'Mute Hi Conga',
  'Open Hi Conga',
  'Low Conga',
  'High Timbale',
  'Low Timbale',
  'High Agogo',
  'Low Agogo',
  'Cabasa',
  'Maracas',
  'Short Whistle',
  'Long Whistle',
  'Short Guiro',
  'Long Guiro',
  'Claves',
  'Hi Wood Block',
  'Low Wood Block',
  'Mute Cuica',
  'Open Cuica',
  'Mute Triangle',
  'Open Triangle',
];
const GM_FIRST = 35;
const GM = /^gm(\d+)$/;

/** Le code d'un élément, nommé quand il est hors du kit : `gm57 (Crash Cymbal 2)`. */
export function drumPieceName(piece: string): string {
  const gm = GM.exec(piece);
  const name = gm ? GM_PERCUSSION[Number(gm[1]) - GM_FIRST] : undefined;
  return name ? `${piece} (${name})` : piece;
}

const MARKS: readonly [string, string][] = [
  ['accent', 'accents'],
  ['ghost', 'ghost notes'],
  ['flam', 'flams'],
  ['roll', 'roulements'],
];

const ranked = (counts: ReadonlyMap<string, number>): string[] => [...counts].sort((one, other) => other[1] - one[1]).map(([name, count]) => `${name} ${count}`);

function countBy(events: readonly NoteEvent[], key: (event: NoteEvent) => string): Map<string, number> {
  const counts = new Map<string, number>();
  for (const event of events) counts.set(key(event), (counts.get(key(event)) ?? 0) + 1);
  return counts;
}

/** Les marques de la partition : leur nombre, les éléments qui les portent et leurs premières mesures. */
function marksLine(events: readonly NoteEvent[]): string | null {
  const parts = MARKS.flatMap(([mark, label]) => {
    const marked = events.filter((event) => event.marks?.includes(mark));
    if (!marked.length) return [];
    const pieces = ranked(countBy(marked, (event) => drumPieceName(event.names[0])));
    return [`${label} ${marked.length} (${listed(pieces, 4)} ; ${listed(unique(marked.map((event) => `m${event.bar}`)), 6)})`];
  });
  return parts.length ? `  Marques : ${parts.join(' ; ')}.` : null;
}

export function drumsBlock(label: string, events: readonly NoteEvent[], timeline: Timeline, lines: ReadonlySet<string>): string[] {
  const pieces = ranked(countBy(events, (event) => drumPieceName(event.names[0])));
  const perBar = [...countBy(events, (event) => String(event.bar))].map(([bar, count]) => [Number(bar), count] as const);
  const loaded = [...perBar].sort((one, other) => other[1] - one[1] || one[0] - other[0]).slice(0, 4).map(([bar, count]) => `m${bar} (${count})`);
  const density = `densité : médiane ${median(perBar.map(([, count]) => count))} coups par mesure jouée, mesures les plus chargées : ${loaded.join(', ')}`;
  const facts = [`${label} — batterie : ${events.length} coup(s) ; pièces jouées : ${pieces.join(', ')} ; ${density}. Ni tonalité, ni accord, ni tessiture.`, marksLine(events), cutLine(timeline, lines)];
  return facts.filter((fact): fact is string => fact !== null);
}
