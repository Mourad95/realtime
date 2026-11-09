import { z } from 'zod';
import { NOTES_ENTRIES, NOTES_MAX, quoted } from './context';

/**
 * Le contexte du piano roll (spec 2026-11-09-chopy-piano-roll §6.1, §7) : pistes, mesures, métrique, tempo, grilles,
 * voies CC et sélection, plus les mesures que `read_notes` a demandées. Comme la partition, le client envoie une
 * structure, jamais du texte de prompt ; le serveur la borne puis la met en texte. Rendu copié de `hub/front`
 * `src/containers/score/roll-assistant/rollContext.ts` (`renderRollContext`), figé des deux côtés par le même golden
 * (`test/fixtures/context/roll-golden.json`, copie de `roll-assistant/__export__/roll-context-golden.json`).
 */

/** Bornes du front (`rollContext.ts`) : 64 pistes, noms de 200, 8 tempos, 16 métriques. */
const TRACKS_MAX = 64;
const NAME_MAX = 200;
const TEMPOS_MAX = 8;
const METERS_MAX = 16;
const BARS_MAX = 10_000;
/** `rollNotation.ts` `ROLL_TEXT_MAX` : une mesure d'une piste, coupée par « … » au-delà. */
export const ROLL_TEXT_MAX = 1200;

const count = (max: number) => z.number().int().min(0).max(max);
const bar = () => z.number().int().min(1).max(BARS_MAX);
const pitch = () => z.number().int().min(0).max(127);

/** La notation de `renderRollBar` (spec §6.7), seule admise : ces lignes partent au modèle, un client forgé n'y glisse pas de texte libre. */
const NUMBER = String.raw`\d+(?:\.\d+)?`;
const TOKEN = String.raw`@${NUMBER}:(?:[A-G][#b]?-?\d{1,2}|[a-z][a-z0-9]{0,7})/${NUMBER}(?:~\d{1,3})?`;
const ROLL_BAR = new RegExp(`^(?:rest|${TOKEN}(?: ${TOKEN})*(?: …)?)$`);

/** `drums` ou `gm-<programme>` (`rollContext.ts` `trackOf`) ; les choix d'instrument, des mots du même alphabet. */
const INSTRUMENT = /^(?:drums|gm-\d{1,3})$/;
const CHOICE = /^[a-z][a-z0-9-]{0,15}$/;

export const rollContextSchema = z.object({
  bars: count(BARS_MAX),
  meters: z.array(z.object({ bar: bar(), num: count(64), den: count(64) })).max(METERS_MAX),
  tempos: z.array(z.object({ bar: bar(), bpm: z.number().int().min(0).max(1000) })).max(TEMPOS_MAX),
  moreTempos: count(BARS_MAX),
  grids: z.array(z.string().regex(/^1\/\d{1,3}T?$/)).max(16),
  ccLanes: z.array(z.string().regex(/^cc\d{1,3}$/)).max(16),
  tracks: z
    .array(
      z.object({
        name: z.string().max(NAME_MAX),
        instrument: z.string().regex(INSTRUMENT),
        notes: count(1_000_000),
        range: z.tuple([pitch(), pitch()]).nullable(),
        muted: z.boolean(),
        solo: z.boolean(),
        volume: z.number().int().min(0).max(150),
        pan: z.number().int().min(-100).max(100),
        choices: z.array(z.string().regex(CHOICE)).max(128),
        /** La piste que la demande vient d'ajouter, marquée par le front à la relance. */
        added: z.boolean().optional(),
      }),
    )
    .max(TRACKS_MAX),
  selection: z
    .object({ notes: count(1_000_000), fromBar: bar(), toBar: bar(), tracks: z.array(z.number().int().min(1).max(TRACKS_MAX)).max(TRACKS_MAX) })
    /** Le front envoie la plus petite et la plus grande mesure touchées (`rollContext.ts`) : une plage à l'envers est un corps forgé. */
    .refine((selection) => selection.toBar >= selection.fromBar)
    .nullable(),
  /** Budgets de la lecture de la partition, repris par `rollReadNotes.ts`. */
  notes: z
    .array(z.object({ track: z.number().int().min(1).max(TRACKS_MAX), bar: bar(), text: z.string().max(ROLL_TEXT_MAX).regex(ROLL_BAR) }))
    .max(NOTES_ENTRIES)
    .refine((notes) => notes.reduce((total, { text }) => total + text.length, 0) <= NOTES_MAX)
    .optional(),
});

export type RollContextData = z.infer<typeof rollContextSchema>;
type RollTrack = RollContextData['tracks'][number];

const NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'] as const;

/** `rollNotation.ts` `pitchName` : `C4` = 60, `C-1` = 0. */
export const pitchName = (value: number): string => `${NAMES[value % 12]}${Math.floor(value / 12) - 1}`;

function trackLine(track: RollTrack, index: number): string {
  const range = track.range ? `, ${pitchName(track.range[0])}-${pitchName(track.range[1])}` : '';
  const fields = [
    `${index + 1} ${quoted(track.name)}`,
    track.instrument,
    `${track.notes} notes${range}`,
    `volume ${track.volume}, pan ${track.pan}`,
    track.muted ? 'muted' : null,
    track.solo ? 'solo' : null,
    `instruments ${track.choices.join(',')}`,
    track.added ? 'new, just added' : null,
  ];
  return fields.filter((field) => field !== null).join(' | ');
}

function selectionLine({ selection }: RollContextData): string {
  if (!selection) return 'selection: none';
  return `selection: ${selection.notes} notes; bars ${selection.fromBar}-${selection.toBar}; tracks ${selection.tracks.join(',')}`;
}

const notesLines = (notes: RollContextData['notes'] = []): string[] =>
  notes.length ? ['notes:', ...notes.map(({ bar: at, track, text }) => `b${at} t${track}: ${text}`)] : [];

export function renderRollContext(data: RollContextData): string {
  const tempos = `${data.tempos.map(({ bar: at, bpm }) => `b${at}=${bpm}`).join(', ')}${data.moreTempos ? ` +${data.moreTempos} changes` : ''}`;
  return [
    `bars ${data.bars} (the roll's bars: a pickup is bar 1)`,
    `meters ${data.meters.map(({ bar: at, num, den }) => `b${at}=${num}/${den}`).join(', ')}`,
    `tempo ${tempos}`,
    `quantize grids ${data.grids.join(',')}`,
    `cc lanes ${data.ccLanes.length ? data.ccLanes.join(',') : 'none (advanced MIDI mode off)'}`,
    'tracks:',
    ...data.tracks.map(trackLine),
    selectionLine(data),
    ...notesLines(data.notes),
  ].join('\n');
}
