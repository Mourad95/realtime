/**
 * Masquage des coordonnées dans le texte libre, avant l'archive : une demande qui cite un e-mail, un numéro ou un lien
 * n'en garde que la nature (`[email]`, `[tel]`, `[url]`). Décision de Joris du 2026-11-07 : archive de 12 mois, e-mails
 * masqués. Le journal chaud (30 jours) reste brut, pour le support.
 *
 * Un numéro, c'est au moins 9 chiffres séparés seulement par des espaces, points, tirets ou parenthèses, dont un groupe
 * d'au moins deux chiffres : une suite de doigtés (`1 2 3 1 2 3 4 5 1`) reste lisible. Une liste de numéros de mesure à
 * deux chiffres sans virgule (`10 11 12 13 14`) a la forme d'un numéro français et se masque : la vie privée l'emporte.
 *
 * Le masquage porte sur la forme compatible (NFKC) du texte, privée de ce qui ne se voit pas (`HIDDEN`) : une adresse
 * coupée par un caractère invisible ou un lien écrit en pleine chasse (une phrase `say` rejetée, `say.ts`) redevient ce
 * qu'elle est, puis se masque. Sans rien à masquer, le texte reste tel qu'il est saisi (emoji composés, pleine chasse),
 * privé des seuls invisibles qui ne composent pas un emoji. Tabulation et sauts de ligne restent dans les deux cas.
 */
export const EMAIL = /[\p{L}\p{N}._%+-]+@[\p{L}\p{N}.-]+\.\p{L}{2,}/gu;
const URL = /\b(?:https?:\/\/|www\.)[^\s"'<>()[\]{}]+/giu;
const PHONE = /\+?\d[\d\s().-]{7,}\d/g;
const PHONE_DIGITS = 9;
const isPhone = (match: string): boolean => match.replace(/\D/g, '').length >= PHONE_DIGITS && /\d{2}/.test(match);

const FREE_TEXT = ['request', 'question', 'answer', 'calls'] as const;

/** Ce qui ne se voit pas : invisibles et contrôles, sauf la tabulation et les sauts de ligne, qui restent du texte. */
const HIDDEN = /(?![\t\n\r])[\p{Cc}\p{Default_Ignorable_Code_Point}]/gu;

/** Ce qui se retire à l'affichage : les invisibles, sauf ceux qui composent un caractère (ZWJ, sélecteurs de variation, idéographiques compris). */
const UNSHOWN = /(?![\t\n\r])(?!\u200d|\p{Variation_Selector})[\p{Cc}\p{Default_Ignorable_Code_Point}]/gu;

const mask = (text: string): string =>
  text
    .replace(EMAIL, '[email]')
    .replace(URL, '[url]')
    .replace(PHONE, (match) => (isPhone(match) ? '[tel]' : match));

/** Le texte masqué : sa forme visible s'il y a de quoi masquer, sinon le texte tel qu'il est saisi, sans ses invisibles. */
export function redact(text: string): string {
  const plain = text.normalize('NFKC').replace(HIDDEN, '');
  const masked = mask(plain);
  return masked === plain ? text.replace(UNSHOWN, '') : masked;
}

/** Copie d'un tour dont chaque champ de texte libre est masqué ; le reste (codes, nombres, dates) est rendu tel quel. */
export function redactEntry<T extends object>(entry: T): T {
  const copy = { ...entry } as Record<string, unknown>;
  for (const field of FREE_TEXT) {
    const value = copy[field];
    if (typeof value === 'string') copy[field] = redact(value);
  }
  return copy as T;
}
