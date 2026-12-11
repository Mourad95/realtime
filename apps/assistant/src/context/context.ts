import { z } from 'zod';

/**
 * Le contexte de partition du prompt. Le client envoie une structure, jamais
 * du texte de prompt (spec Chopy §5.1) ; le serveur la borne puis la met en
 * texte. Rendu copié de `hub/front`
 * `src/containers/score-editor/model/commands/context.ts`
 * (`renderAssistantContext`), figé des deux côtés par le même golden
 * (`test/fixtures/context/golden.json`, copie de `commands/__export__`).
 */

export const CONTEXT_MAX = 1600;
const NAME_MAX = 24;
/** Bornes du corps : larges devant une vraie partition, étroites devant un client forgé. */
const FIELD_MAX = 200;
const PARTS_MAX = 64;

const count = (max: number) => z.number().int().min(0).max(max);

/** Plafonds d'une lecture, les plus hauts (`commands/readNotes.ts`), et de `commands/barNotation.ts` : les notes ne comptent pas dans `CONTEXT_MAX`. */
export const NOTES_ENTRIES = 360;
export const NOTES_MAX = 24_000;
const BAR_MAX = 400;
const STAVES_MAX = 4;

/** La notation de `renderBar`, seule admise : ces lignes partent au modèle, un client forgé n'y glisse pas de texte libre. */
const NUMBER = String.raw`\d+(?:\.\d+)?`;
const DURATION = `(?:[whqest]\\.?|${NUMBER})`;
/** Une hauteur, ou sur une batterie l'élément du kit et ses marques (`snare_accent`, `gm57`), comme `analysis/read-bar.ts`. */
const PITCH = String.raw`(?:[A-G](?:bb|b|##|#)?-?\d{1,2}~?(?:f\d)?(?:s\d{1,2})?|[a-z][a-z0-9]{0,7}~?(?:_(?:accent|ghost|flam|roll))*)`;
const VOICE = `${PITCH}(?:,${PITCH})*/${DURATION}`;
const TOKEN = `(?:\\d+@${NUMBER}:${VOICE}(?:\\+${VOICE})*|r@${NUMBER}/${DURATION})`;
const BAR = new RegExp(`^(?:rest|${TOKEN}(?: ${TOKEN})*(?: …)?)$`);

/**
 * Type, clé, mode et unité de temps sont des unions de littéraux côté front (`scoreModel.ts`, `instruments.ts`) ;
 * l'accord est une clé de préréglage ou des hauteurs MIDI jointes (`tunings.ts`, `presetOf`), décimales possibles à
 * l'import d'un MusicXML. Un mot, pas une liste fermée : une valeur ajoutée au front ne casse pas ce service.
 */
const word = () => z.string().max(16).regex(/^[A-Za-z0-9]*$/);
const TUNING = /^[A-Za-z0-9,.+-]*$/;

export const contextSchema = z.object({
  title: z.string().max(FIELD_MAX),
  composer: z.string().max(FIELD_MAX),
  time: z.object({ beats: count(64), beatType: count(64) }),
  tempo: z.object({ bpm: z.number().min(0).max(1000), beatUnit: word(), dotted: z.boolean() }),
  keyFifths: z.number().int().min(-7).max(7),
  measureCount: count(10_000),
  parts: z
    .array(
      z.object({
        name: z.string().max(FIELD_MAX),
        type: word(),
        clefs: z.array(word()).max(4),
        tab: z.object({ mode: word(), tuning: z.string().max(64).regex(TUNING), capo: count(24) }).nullable(),
        hidden: z.boolean(),
        /** La partie que la demande vient d'ajouter, marquée par le front à la relance. */
        added: z.boolean().optional(),
      }),
    )
    .max(PARTS_MAX),
  selection: z
    .object({ notes: count(1_000_000), fromMeasure: count(10_000), toMeasure: count(10_000), parts: z.array(count(PARTS_MAX)).max(PARTS_MAX) })
    .nullable(),
  notes: z
    .array(z.object({ measure: count(10_000), part: count(PARTS_MAX), staff: count(STAVES_MAX), text: z.string().max(BAR_MAX).regex(BAR) }))
    .max(NOTES_ENTRIES)
    .refine((notes) => notes.reduce((total, { text }) => total + text.length, 0) <= NOTES_MAX)
    .optional(),
  /** Les noms des notes que l'éditeur écrit au-dessus de la portée (front `noteNames.ts`) ; absents s'il n'en écrit pas. */
  noteNames: z.enum(['letters', 'solfege']).optional(),
});

export type AssistantContextData = z.infer<typeof contextSchema>;
type ContextPart = AssistantContextData['parts'][number];

/** Coupé à `NAME_MAX` unités UTF-16, sans laisser de moitié de paire de substitution, que JSON échapperait. */
const clip = (text: string) => (text.length > NAME_MAX ? `${text.slice(0, NAME_MAX - 1).replace(/[\ud800-\udbff]$/, '')}…` : text);

/**
 * Ce que JSON.stringify laisse brut et qui ferait sortir un texte de sa ligne ou du bloc `<score>`, ou y cacherait du texte :
 * tout ce qu'Unicode tient pour invisible (Default_Ignorable_Code_Point : sens d'écriture, largeur nulle, ZWJ, sélecteurs de
 * variation, étiquettes). Échappé en `\uXXXX` par unité UTF-16, comme le fait JSON (RFC 8259 §7).
 */
const RAW = /[\u007f-\u009f\u2028\u2029<>\p{Default_Ignorable_Code_Point}]/gu;

/**
 * Titre, compositeur et noms de parties viennent du fichier, souvent d'un tiers (Anthropic, « Mitigate jailbreaks »).
 * Un nom que JSON échapperait (contrôles, `"`, `\`), ou porteur de `|` ou d'un caractère de `RAW`, est rendu en chaîne
 * JSON, les caractères de `RAW` échappés. Les autres restent nus : des guillemets partout déplaçaient des décisions du modèle au banc (−6 justes sur 1 101, wiki assistant).
 * Même rendu que hub/front, tenu par le golden commun.
 */
export const quoted = (text: string) => {
  const clipped = clip(text);
  const json = JSON.stringify(clipped);
  if (json === `"${clipped}"` && !clipped.includes('|') && clipped.search(RAW) === -1) return clipped;
  return json.replace(RAW, (match) =>
    match
      .split('')
      .map((unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, '0')}`)
      .join(''),
  );
};

function partLine(part: ContextPart, index: number): string {
  const tab = part.tab ? `tab ${part.tab.mode}, tuning ${part.tab.tuning}, capo ${part.tab.capo}` : null;
  const fields = [`${index + 1} ${quoted(part.name)}`, part.type, `staves ${part.clefs.join(',')}`, tab, part.hidden ? 'hidden' : null, part.added ? 'new, just added' : null];
  return fields.filter((field) => field !== null).join(' | ');
}

function selectionLine({ selection }: AssistantContextData): string {
  if (!selection) return 'selection: none';
  return `selection: ${selection.notes} notes; measures ${selection.fromMeasure}-${selection.toMeasure}; parts ${selection.parts.join(',')}`;
}

/** Les parties tant qu'elles tiennent dans le plafond, puis « +N parts ». */
function fitParts(lines: string[], head: string[], tail: string[]): string[] {
  const fixed = [...head, ...tail].join('\n').length;
  let length = fixed;
  const kept: string[] = [];
  for (const [index, line] of lines.entries()) {
    const more = `\n+${lines.length - index} parts`;
    if (length + line.length + 1 + (index < lines.length - 1 ? more.length : 0) > CONTEXT_MAX) return [...kept, more.slice(1)];
    kept.push(line);
    length += line.length + 1;
  }
  return kept;
}

/** Hors du plafond de la base : sans notes, le contexte ne change pas d'un caractère. */
const notesLines = (notes: AssistantContextData['notes'] = []): string[] =>
  notes.length ? ['notes:', ...notes.map(({ measure, part, staff, text }) => `m${measure} p${part} s${staff}: ${text}`)] : [];

export function renderAssistantContext(data: AssistantContextData): string {
  const { time, tempo } = data;
  const head = [
    `title: ${quoted(data.title)}`,
    `composer: ${quoted(data.composer)}`,
    `time ${time.beats}/${time.beatType}; tempo ${tempo.bpm} ${tempo.beatUnit}${tempo.dotted ? ' dotted' : ''}; key ${data.keyFifths}; measures ${data.measureCount}${data.noteNames ? `; note names ${data.noteNames}` : ''}`,
    'parts:',
  ];
  const tail = [selectionLine(data)];
  return [...head, ...fitParts(data.parts.map(partLine), head, tail), ...tail, ...notesLines(data.notes)].join('\n');
}
