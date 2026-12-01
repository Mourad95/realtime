/**
 * Corps sans tableau des sections repliées, en essai (Task 650) : sur Android,
 * un bloc `table` déplié se lit mal (colonne des libellés presque pleine
 * largeur, défilement horizontal, libellés perdus en défilant ; essai O du
 * 2026-12-01). Même matière que le tableau (`render-tables.ts` § `Row`), écrite
 * en texte par indicateur : la valeur du Hub et sa moyenne 7 j, puis les deux
 * familles. Trois mises en page candidates, une seule sera gardée :
 *
 * - `listBody` : liste `rich_text` à puces, familles en sous-puce ;
 * - `fieldsBody` : une case par indicateur en champs de `section` (deux
 *   colonnes sur ordinateur, rendu mobile non documenté) ;
 * - `layoutBody` : bloc `layout`, trois cases par rangée sur ordinateur, « On
 *   mobile, row items always stack vertically » (docs.slack.dev, bloc layout,
 *   lu le 2026-12-01).
 */
import type { PastAggregate } from './aggregate';
import { DASH, MEAN_LABEL, NBSP, type Block } from './render-format';
import type { Row } from './render-tables';

export interface Indicator {
  label: string;
  hub: string;
  /** Moyenne 7 j du Hub ; absente sans les 7 jours précédents ou sans valeur (« — »). */
  mean?: string;
  /** « Transcr. 802,08 € · Appr. 266,04 € » ; absente pour une ligne du Hub seul (inscriptions). */
  families?: string;
}

/** `previous` : les 7 jours qui précèdent le rapport, ou vide s'il en manque un. */
export function indicators(rows: readonly Row[], agg: PastAggregate, previous: readonly PastAggregate[]): Indicator[] {
  return rows.map((row) => {
    const [t, l, hub] = row.values(agg);
    const mean = previous.length > 0 ? row.mean(previous) : DASH;
    return {
      label: row.label,
      hub,
      ...(mean === DASH ? {} : { mean }),
      ...(t === DASH && l === DASH ? {} : { families: `Transcr.${NBSP}${t} · Appr.${NBSP}${l}` }),
    };
  });
}

/** « *1 068,12 €* · moy. 7 j 569,55 € » */
export const hubLine = ({ hub, mean }: Indicator) => (mean ? `*${hub}* · ${MEAN_LABEL} ${mean}` : `*${hub}*`);

/** Texte d'une case : libellé, Hub et moyenne, familles. */
export const indicatorText = (indicator: Indicator) =>
  [`*${indicator.label}*`, hubLine(indicator), indicator.families].filter(Boolean).join('\n');

type Styled = { type: 'text'; text: string; style?: { bold: true } };
type RichSection = { type: 'rich_text_section'; elements: Styled[] };
type RichList = { type: 'rich_text_list'; style: 'bullet'; indent: number; elements: RichSection[] };
export type RichTextBlock = { type: 'rich_text'; elements: RichList[] };

const plain = (text: string): Styled => ({ type: 'text', text });
const bold = (text: string): Styled => ({ type: 'text', text, style: { bold: true } });
const bullet = (indent: number, elements: Styled[]): RichList => ({
  type: 'rich_text_list',
  style: 'bullet',
  indent,
  elements: [{ type: 'rich_text_section', elements }],
});

/**
 * • *Encaissé brut* : *1 068,12 €* · moy. 7 j 569,55 €
 *   ◦ Transcr. 802,08 € · Appr. 266,04 €
 * Une sous-liste s'écrit en `rich_text_list` consécutive d'`indent` supérieur.
 */
export function listBody(items: readonly Indicator[]): RichTextBlock {
  const elements = items.flatMap((item) => {
    const head = [bold(item.label), plain(' : '), bold(item.hub), ...(item.mean ? [plain(` · ${MEAN_LABEL} ${item.mean}`)] : [])];
    return [bullet(0, head), ...(item.families ? [bullet(1, [plain(item.families)])] : [])];
  });
  return { type: 'rich_text', elements };
}

// Champs de `section` : 10 au plus (docs.slack.dev, bloc section).
const SLACK_MAX_FIELDS = 10;

export function fieldsBody(items: readonly Indicator[]): Block {
  if (items.length > SLACK_MAX_FIELDS) throw new Error(`${items.length} indicateurs, ${SLACK_MAX_FIELDS} champs au plus`);
  return { type: 'section', fields: items.map((item) => ({ type: 'mrkdwn', text: indicatorText(item) })) };
}

type LayoutItem = { block: Block };
export type LayoutBlock = {
  type: 'layout';
  label: string;
  rows: { items: LayoutItem[] }[];
  fallback: RichTextBlock[];
};

// Bloc `layout` : 5 rangées de 3 cases au plus (docs.slack.dev, bloc layout).
const LAYOUT_PER_ROW = 3;
const LAYOUT_MAX_ROWS = 5;

/**
 * Trois cases par rangée ; la liste en repli pour un client sans `layout`, qui
 * sinon n'afficherait rien (« Slack doesn't generate fallback content »).
 */
export function layoutBody(label: string, items: readonly Indicator[]): LayoutBlock {
  const rows: { items: LayoutItem[] }[] = [];
  for (let i = 0; i < items.length; i += LAYOUT_PER_ROW) {
    rows.push({ items: items.slice(i, i + LAYOUT_PER_ROW).map((item) => ({ block: { type: 'section', text: { type: 'mrkdwn', text: indicatorText(item) } } })) });
  }
  if (rows.length > LAYOUT_MAX_ROWS) throw new Error(`${rows.length} rangées, ${LAYOUT_MAX_ROWS} au plus`);
  return { type: 'layout', label, rows, fallback: [listBody(items)] };
}
