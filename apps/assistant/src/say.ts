import { EMAIL } from './redact';

/**
 * Le contrôle du texte libre `say`, commun aux profils qui répondent par une phrase (spec 2026-11-10-chopy-analyse-musicale
 * D2, qui reprend la spec 2247 D2 et son lot 0). Le texte part tel quel dans l'interface, en texte simple : rien n'y doit
 * faire lien, balise ou texte caché. Un échec vaut `not_understood`, sans débit (`pipeline.ts`, `heard`).
 */

/** La réponse de l'Analyse : 1 200 caractères, le double des 600 d'Explication (D2), sous les 2 000 du journal (`ANSWER_MAX`). */
export const SAY_MAX = 1200;

export type SayFault = 'not_text' | 'empty' | 'too_long' | 'control' | 'invisible' | 'link' | 'html' | 'email' | 'domain' | 'code';

/** Le préfixe du code de rejet au journal (`say_domain`…), écrit par `pipeline.ts` et lu par le fil Slack (`feed.ts`). */
export const SAY_CODE = 'say_';
export const sayCode = (fault: SayFault): string => `${SAY_CODE}${fault}`;

/** Les caractères de contrôle (C0, DEL, C1, saut de ligne compris) et les séparateurs Unicode de ligne et de paragraphe. */
const CONTROL = /[\p{Cc}\u2028\u2029]/u;
/** Ce qu'Unicode tient pour invisible : largeur nulle, marques bidi, sélecteurs de variation, étiquettes (comme `RAW`, `context/context.ts`). */
const INVISIBLE = /\p{Default_Ignorable_Code_Point}/u;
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

/** La phrase de l'Édition (spec 2026-11-15-chopy-edition-reflechie §2.4) : 400 caractères au plus ; la consigne en vise 300, le banc v3 en relève 358 au plus (570 phrases). */
export const EDIT_SAY_MAX = 400;
/** Un nom de commande ou de code (`transpose_to_key`, `out_of_scope`) : deux mots joints par un souligné. */
const CODE_NAME = /[\p{L}\p{N}]_[\p{L}\p{N}]/u;

/**
 * Le contrôle commun, puis aucun nom de commande ni de code, que l'utilisateur ne comprendrait pas (corpus prod du
 * 2026-11-15, 3 phrases sur 35 de l'Édition citaient `transpose_to_key` ou `set_tempo`). L'Édition et le guide l'exigent.
 */
export function codedSayFault(say: unknown, max: number): SayFault | null {
  const fault = sayFault(say, max);
  if (fault) return fault;
  return CODE_NAME.test((say as string).normalize('NFKC')) ? 'code' : null;
}

export const editSayFault = (say: unknown): SayFault | null => codedSayFault(say, EDIT_SAY_MAX);
