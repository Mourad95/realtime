/**
 * La mémoire commune d'une conversation (Édition et Analyse) : un fil ordonné, le plus ancien d'abord, de deux sortes
 * d'entrées. Une modification appliquée par Chopy (la demande et ses commandes, sans les notes écrites, que le front
 * retire) et une réponse de l'analyste (la question et sa réponse). Une modification annulée reste dans le fil, marquée
 * `undone` (front) : l'Analyse la dit annulée, l'Édition ne la lit pas (`liveMemory`).
 *
 * Chaque profil la rend à sa façon, dans le tour (jamais dans les consignes, mises en cache) : le détail pour les
 * entrées récentes, l'essentiel pour les plus anciennes, de sorte que six échanges coûtent à peine plus que deux.
 */

export const MEMORY_MAX = 6;
/** Un résumé de modification : assez pour dire quoi et où, jamais les notes. */
export const SUMMARY_MAX = 200;
/** Une valeur texte d'un réglage, dans un résumé. */
export const TEXT_MAX = 24;
/** Une entrée ancienne (demande, question ou réponse) : l'idée, pas le texte. */
export const OLD_MAX = 160;

export interface EditEntry {
  request: string;
  /** Les commandes de la surface (Édition) ou leur forme lâche (Analyse) : seules leur nom, cible et réglages se lisent. */
  commands: readonly { command: string; target?: object; params?: object }[];
  /** Annulée depuis : la partition ne la montre plus. Sans cette trace, l'Analyse reniait la réponse qui l'avait proposée. */
  undone?: true;
}
export interface AnswerEntry {
  question: string;
  say: string;
}
export type MemoryEntry = EditEntry | AnswerEntry;

export const isEdit = (entry: MemoryEntry): entry is EditEntry => 'commands' in entry;

/** Le fil sans les modifications annulées : celui que lit l'Édition, comme avant que le front ne les garde. */
export const liveMemory = <E extends MemoryEntry>(memory: readonly E[]): E[] => memory.filter((entry) => !isEdit(entry) || !entry.undone);

/** Les `max` premiers points de code, sans marque : la borne d'une demande ou d'une question, comme celle du corps. */
export const head = (text: string, max: number): string => Array.from(text).slice(0, max).join('');

/** En points de code, comme les autres bornes du service : une coupe ne casse pas un emoji. */
export function clip(text: string, max: number): string {
  const chars = Array.from(text);
  return chars.length <= max ? text : `${chars.slice(0, max - 1).join('')}…`;
}

/** Des numéros en plages : 2, 3, 7 → « 2-3,7 ». */
function spans(numbers: readonly number[]): string {
  const sorted = [...new Set(numbers)].sort((a, b) => a - b);
  const parts: string[] = [];
  for (let start = 0; start < sorted.length; ) {
    let end = start;
    while (end + 1 < sorted.length && sorted[end + 1] === sorted[end]! + 1) end += 1;
    parts.push(start === end ? `${sorted[start]}` : `${sorted[start]}-${sorted[end]}`);
    start = end + 1;
  }
  return parts.join(',');
}

const barOf = (item: unknown) => (item && typeof item === 'object' ? ((item as { measure?: unknown }).measure ?? (item as { bar?: unknown }).bar) : item);

/** Une valeur simple, coupée ; une liste de mesures en plages ; le reste (notes, objets) ne s'y lit pas. */
function shown(value: unknown): string | null {
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (typeof value === 'string') return clip(value, TEXT_MAX);
  if (!Array.isArray(value) || !value.length) return null;
  const bars = value.map(barOf);
  if (bars.every((bar) => typeof bar === 'number')) return spans(bars as number[]);
  return bars.every((bar) => typeof bar === 'string') ? clip(bars.join(','), TEXT_MAX) : null;
}

function pairs(record: object | undefined): string[] {
  return Object.entries(record ?? {}).flatMap(([key, value]) => {
    const text = shown(value);
    return text === null ? [] : [`${key}=${text}`];
  });
}

/** Les commandes d'une modification en une ligne : la commande, sa cible, ses réglages simples. */
export function summarize(commands: EditEntry['commands']): string {
  if (!commands.length) return 'nothing';
  const line = commands.map(({ command, target, params }) => [command, ...pairs(target), ...pairs(params)].join(' ')).join('; ');
  return clip(line, SUMMARY_MAX);
}

/** Les rangs des `count` dernières modifications du fil, que l'Édition rend en entier. */
export function recentEdits(memory: readonly MemoryEntry[], count: number): Set<number> {
  const indexes = memory.flatMap((entry, index) => (isEdit(entry) ? [index] : []));
  return new Set(indexes.slice(-count));
}

/** Le rang de la dernière réponse du fil, que chaque profil rend en entier : « fais ce que tu viens de proposer ». */
export function lastAnswer(memory: readonly MemoryEntry[]): number {
  return memory.findLastIndex((entry) => !isEdit(entry));
}
