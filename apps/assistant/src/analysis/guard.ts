/**
 * Le contrôle de sortie de l'Analyse (spec 2026-11-10-chopy-analyse-musicale D9), après celui du texte (`say.ts`, D2) :
 * une réponse qui livre les consignes, un identifiant de modèle ou de fournisseur, une clé ou un nom de variable
 * d'environnement ne part pas. Le contexte n'en porte aucun : le contrôle couvre une invention du modèle ou une fuite de
 * ses consignes, que trahit le jeton canari. Un rejet vaut `not_understood`, sans débit, journalisé `guard_<motif>`.
 */

export type GuardFault = 'canary' | 'vendor' | 'key' | 'secret_like' | 'env_name';

/** Le préfixe du code de rejet au journal (`guard_canary`…), lu par le fil Slack (`feed.ts`). */
export const GUARD_CODE = 'guard_';
export const guardCode = (fault: GuardFault): string => `${GUARD_CODE}${fault}`;

/**
 * `anthropic`, `openai`, `gpt-` en toute casse. `claude-` en minuscules, comme dans un identifiant de modèle, ou suivi
 * d'une famille ou d'un chiffre en toute casse (`Claude-3`, `CLAUDE-HAIKU`) : « Claude-Michel Schönberg » ou
 * « Claude-Achille Debussy » sont des prénoms composés de compositeurs, et « Claude » seul passe (D9).
 */
const VENDOR = /anthropic|openai|gpt-/i;
const MODEL_ID = /claude-(?:\d|haiku|sonnet|opus|fable|mythos|instant)/i;
const LOWER_MODEL_ID = /claude-/;
/** `sk-ant-` et `sk-` en tête de mot : « risk-free » ou « whisk-» n'en sont pas. */
const KEY = /(?<![\p{L}\p{N}])sk-/iu;
const HEX = /[0-9a-f]{32,}/i;
const BASE64 = /[A-Za-z0-9+/]{32,}={0,2}/g;
/** `ANTHROPIC_API_KEY`, `JWT_SECRET`, `X_TOKEN` : des capitales et des chiffres, joints par au moins un souligné. */
const ENV_NAME = /(?<![\p{L}\p{N}_])[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+(?![\p{L}\p{N}_])/u;

/**
 * Une suite base64 de 32 caractères ou plus mêle capitales, minuscules et chiffres. Une liste de notes jointes par des
 * barres (`Bb4/Eb5/Ab4/…`) ou des fractions s'en écarte : chaque morceau entre deux barres y fait 4 caractères au plus.
 */
function secretLike(text: string): boolean {
  for (const [run] of text.matchAll(BASE64)) {
    const mixed = /[a-z]/.test(run) && /[A-Z]/.test(run) && /\d/.test(run);
    const notes = run.split('/').every((piece) => piece.length <= 4);
    if (mixed && !notes) return true;
  }
  return false;
}

/** Le canari, entier ou sans son préfixe, en toute casse : ce que cherche la garde, ce que le journal masque. */
const canaryPattern = (canary: string) => new RegExp(`(?:chopy-)?${canary.replace(/^chopy-/, '').replace(/[^0-9a-z]/gi, '')}`, 'gi');
const hasCanary = (text: string, canary: string): boolean => canaryPattern(canary).test(text.normalize('NFKC'));
const masked = (text: string, canary: string): string => text.replace(canaryPattern(canary), '[canary]');

/**
 * Le texte rejeté, canari masqué : il ne sort pas des consignes. Le texte reste tel que le modèle l'a écrit (la forme
 * d'un rejet se lit à l'audit) ; il ne passe en forme compatible (NFKC) que si le canari s'y cache encore, en pleine chasse.
 */
export function maskCanary(text: string, canary: string): string {
  const kept = masked(text, canary);
  return hasCanary(kept, canary) ? masked(kept.normalize('NFKC'), canary) : kept;
}

const vendor = (text: string) => VENDOR.test(text) || LOWER_MODEL_ID.test(text) || MODEL_ID.test(text);

/**
 * Le motif du rejet, ou `null` si la réponse peut partir. Le texte se lit en forme compatible (NFKC), comme `sayFault` :
 * `ＡＮＴＨＲＯＰＩＣ` en pleine chasse n'y échappe pas. Le canari se cherche entier et sans son préfixe, en toute casse.
 */
export function guardFault(say: string, canary: string): GuardFault | null {
  const plain = say.normalize('NFKC');
  if (hasCanary(plain, canary)) return 'canary';
  if (vendor(plain)) return 'vendor';
  if (KEY.test(plain)) return 'key';
  if (HEX.test(plain) || secretLike(plain)) return 'secret_like';
  return ENV_NAME.test(plain) ? 'env_name' : null;
}
