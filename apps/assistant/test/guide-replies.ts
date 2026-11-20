import type { Completion } from '../src/anthropic';
import type { Identity, IdentityResult } from '../src/identity';
import { QUESTIONS_LEFT, usage, USER } from './service-deps';

/** Les réponses du guide que rejouent les tests de la route. */
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export const GUIDED = { say: 'Le PDF est toujours gratuit : ouvrez le menu Télécharger de la partition.', offer: 'galaxy', app: 'guitarconvert' };
/** La langue de la demande se nomme en tête de la sortie, hors de la forme, comme le modèle la rend. */
export const guideReply = (value: Record<string, unknown>, language?: string): Completion =>
  ({ calls: [], usage, text: JSON.stringify({ ...(language === undefined ? {} : { language }), reply: value }) });
/** La forme `guide` du questionnaire, avec ce que la demande dit des questions. */
export const questionnaireReply = (said: Record<string, string> = {}): Completion =>
  ({ calls: [], usage, text: JSON.stringify({ said: { target: 'unknown', source: 'unknown', content: 'unknown', mode: 'unknown', ...said }, reply: { kind: 'guide' } }) });
export const sayReply = (say = GUIDED.say, offer = GUIDED.offer, app = GUIDED.app): Completion => guideReply({ kind: 'say', say, offer, app });
export const USED = { ...QUESTIONS_LEFT, used: 4 };
/** Un morceau du guide que le HUB n'a pas rendu : `unknown` hors du type du schéma (le `catch` le fabrique). */
export const UNK = 'unknown' as never;
export const withGuide = (guide: Identity['guide']): IdentityResult => ({ kind: 'user', identity: { ...(USER as { identity: Identity }).identity, guide } });
