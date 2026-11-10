import { EMAIL } from './redact';

/**
 * Le contrôle du texte libre `say`, commun aux profils qui répondent par une phrase (spec 2026-11-10-chopy-analyse-musicale
 * D2, qui reprend la spec 2247 D2 et son lot 0). Le texte part tel quel dans l'interface, en texte simple : rien n'y doit
 * faire lien, balise ou texte caché. Un échec vaut `not_understood`, sans débit (`pipeline.ts`, `heard`).
 */

/** La réponse de l'Analyse : 1 200 caractères, le double des 600 d'Explication (D2), sous les 2 000 du journal (`ANSWER_MAX`). */
export const SAY_MAX = 1200;

export type SayFault = 'not_text' | 'empty' | 'too_long' | 'control' | 'invisible' | 'link' | 'html' | 'email' | 'domain';

/** Les caractères de contrôle (C0, DEL, C1, saut de ligne compris) et les séparateurs Unicode de ligne et de paragraphe. */
const CONTROL = /[\p{Cc}\u2028\u2029]/u;
/** Ce qu'Unicode tient pour invisible : largeur nulle, marques bidi, sélecteurs de variation, étiquettes (comme `RAW`, `context/context.ts`). */
const INVISIBLE = /\p{Default_Ignorable_Code_Point}/u;
const CONTROLS = new RegExp(CONTROL.source, 'gu');
const INVISIBLES = new RegExp(INVISIBLE.source, 'gu');
/** Spec 2247 lot 0 : `http` et `www.`. */
const LINK = /http|www\./i;
/** D2 : un domaine nu (`bit.ly/x`, `exemple.fr`), un mot, un point, un suffixe de 2 lettres ou plus. Un point collé au mot suivant y tombe aussi. */
const DOMAIN = /[\p{L}\p{N}-]+\.\p{L}{2,}/u;

/**
 * Le motif du rejet, ou `null` si le texte peut partir. La longueur se compte en points de code (`Array.from`), comme
 * `fits` (`service.ts`). Liens, balises et domaines se cherchent sur la forme compatible (NFKC) : `ｗｗｗ．` ou `exemple．fr`
 * en pleine chasse n'y échappent pas.
 */
export function sayFault(say: unknown, max: number): SayFault | null {
  if (typeof say !== 'string') return 'not_text';
  if (say.trim() === '') return 'empty';
  if (CONTROL.test(say)) return 'control';
  if (INVISIBLE.test(say)) return 'invisible';
  if (Array.from(say).length > max) return 'too_long';
  const plain = say.normalize('NFKC');
  if (LINK.test(plain)) return 'link';
  if (plain.includes('<')) return 'html';
  if (plain.search(EMAIL) !== -1) return 'email';
  return DOMAIN.test(plain) ? 'domain' : null;
}

/**
 * Un texte rejeté, tel qu'on peut le montrer (fil Slack, `feed.ts`) : sa forme compatible, sans invisible, chaque
 * contrôle changé en espace. Un lien coupé par un caractère invisible ou écrit en pleine chasse redevient un lien, que
 * `redact` masque ensuite.
 */
export const visible = (text: string): string => text.normalize('NFKC').replace(INVISIBLES, '').replace(CONTROLS, ' ');
