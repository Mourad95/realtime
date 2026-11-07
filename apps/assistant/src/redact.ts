/**
 * Masquage des coordonnées dans le texte libre, avant l'archive : une demande qui cite un e-mail, un numéro ou un lien
 * n'en garde que la nature (`[email]`, `[tel]`, `[url]`). Décision de Joris du 2026-11-07 : archive de 12 mois, e-mails
 * masqués. Le journal chaud (30 jours) reste brut, pour le support.
 *
 * Les motifs épargnent la musique : un tempo, des numéros de mesure ou une liste de hauteurs n'ont jamais 9 chiffres
 * d'affilée, séparés seulement par des espaces, points, tirets ou parenthèses.
 */
const EMAIL = /[\p{L}\p{N}._%+-]+@[\p{L}\p{N}.-]+\.\p{L}{2,}/gu;
const URL = /\b(?:https?:\/\/|www\.)[^\s"'<>()[\]{}]+/giu;
const PHONE = /\+?\d[\d\s().-]{7,}\d/g;
const PHONE_DIGITS = 9;

const FREE_TEXT = ['request', 'question', 'answer', 'calls'] as const;

export function redact(text: string): string {
  return text
    .replace(EMAIL, '[email]')
    .replace(URL, '[url]')
    .replace(PHONE, (match) => (match.replace(/\D/g, '').length >= PHONE_DIGITS ? '[tel]' : match));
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
