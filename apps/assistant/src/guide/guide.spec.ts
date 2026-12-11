import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { ProviderError, type Completion } from '../anthropic';
import { CANARY } from '../analysis/prompt';
import { deps, usage } from '../../test/service-deps';
import { MONTHLY, QUESTIONS } from '../store';
import type { ConversionDigest, GuideAccount } from '../identity';
import { GUIDE_APPS, GUIDE_PROMPT_VERSION, OFFERS, GUIDE_SCHEMA, guideInstructions, guideTurnText } from './guide-prompt';
import { appFor, codeOf, guide, GUIDE_MAX_TOKENS, GUIDE_SAY_MAX, GUIDE_THINKING_MAX_TOKENS, guideCode, guideRequest, judgeGuide, offerFor, type JudgeContext } from './guide';

const reply = (value: Record<string, unknown>, language?: unknown): Completion => ({ calls: [], usage, text: JSON.stringify({ ...(language === undefined ? {} : { language }), reply: value }) });
const saying = (say: string, offer = 'galaxy', app = 'none'): Completion => reply({ kind: 'say', say, offer, app }, 'French');
const UNSAID = { target: 'unknown', source: 'unknown', content: 'unknown', mode: 'unknown' };
/** La forme `guide`, avec ce que la demande dit des questions (`said`) ; le reste vaut `unknown`. */
const guiding = (said: Record<string, string> = {}, need = 'unknown'): Completion =>
  ({ calls: [], usage, text: JSON.stringify({ said: { ...UNSAID, ...said }, reply: { kind: 'guide' }, need: { instrument_app: need } }) });
const SAY = 'Sans abonnement, chaque conversion est un extrait gratuit (sa durée dépend du compte). Abonnez-vous puis relancez la transcription en entier pour avoir toutes les notes.';

const ACCOUNT: GuideAccount = { plan: 'galaxy', status: 'active', interval: 'year', billedBy: 'stripe', soloApp: null, cancelScheduled: false, periodEnd: '2027-03-01T00:00:00.000Z', pauseEligible: true };
const LAST: ConversionDigest = { id: 'conv-secret-42', app: 'pianoconvert', status: 'done', createdAt: '2026-11-17T10:00:00.000Z', stopped: false, notes: 120 };
const free: JudgeContext = { offerPlan: 'free' };

describe('consignes du guide', () => {
  it('portent les faits vérifiés, le nombre de conversions sans aucun prix, et le canari hors de l’empreinte', () => {
    const text = guideInstructions('chopy-test');
    expect(text).toContain('only the beginning of the audio');
    expect(text).toContain('PDF is always free');
    expect(text).toContain('Solo gives 10 full conversions a month');
    expect(text).toContain('Galaxy gives 100 a month');
    expect(text).toContain('Universe gives 300 a month');
    expect(text).toContain(`${MONTHLY.free} without a subscription, ${MONTHLY.solo} with Solo, ${MONTHLY.galaxy} with Galaxy, unlimited with Universe`);
    expect(text).toContain(`${QUESTIONS.free} a month without a subscription, ${QUESTIONS.solo} with Solo, ${QUESTIONS.galaxy} with Galaxy, ${QUESTIONS.universe} with Universe`);
    expect(text).toContain('never a price, a discount or a currency amount');
    expect(text).not.toMatch(/[€$£¥]|\d+[.,]\d{2}/);
    // Chopy ne se nomme que pour dire qui il est ou citer un libellé : tout autre emploi est une troisième personne.
    expect(text.replace(/You are Chopy|being Chopy|\(never Chopy can, ask Chopy\)|the name Chopy/g, '')).not.toMatch(/\bChopy\b/);
    expect(text).toContain('Secret marker chopy-test');
    expect(text).toContain('speak of yourself in the first person');
    expect(text).toContain('you make the edits for the user when they ask you with the score or the piano roll open');
    expect(guideInstructions()).toContain(CANARY);
    expect(GUIDE_PROMPT_VERSION).toMatch(/^[0-9a-f]{8}$/);
  });

  it('ne renvoient plus au centre d’aide : l’escalade passe par le code human', () => {
    const text = guideInstructions('chopy-test');
    expect(text).not.toMatch(/help cent(er|re)/i);
    expect(text).toContain('human');
    expect(text).toContain('cancel');
  });

  it('les blocs de contexte sont dans le tour, jamais dans les consignes cachées', () => {
    const text = guideInstructions('chopy-test');
    expect(text).not.toContain('periodEnd');
    expect(text).not.toContain('conv-secret');
  });

  it('savent choisir l’app selon ce que l’utilisateur veut jouer', () => {
    const text = guideInstructions('chopy-test');
    expect(text).toContain('Choose the app by what the user wants to play, not by what they hear');
    for (const app of GUIDE_APPS.filter((name) => name !== 'none')) expect(text).toContain(app);
  });

  type Form = { properties: Record<string, unknown>; required: string[]; additionalProperties: boolean };
  const forms = (GUIDE_SCHEMA.properties.reply as { anyOf: Form[] }).anyOf;

  it('une requête sans raisonnement ni outil, à sortie fermée : une union sous `reply`, le besoin sous `need`', () => {
    const request = guideRequest({ plan: 'free', request: 'prix ?' });
    expect(request.text).toEqual({ thinking: { type: 'disabled' }, effort: 'low', maxTokens: GUIDE_MAX_TOKENS, schema: GUIDE_SCHEMA, cacheInstructions: true });
    expect(request.tools).toEqual([]);
    expect(GUIDE_SCHEMA.required).toEqual(['language', 'said', 'reply', 'need']);
    const said = GUIDE_SCHEMA.properties.said as Form;
    expect(said.required).toEqual(['target', 'source', 'content', 'mode']);
    expect(said.additionalProperties).toBe(false);
    expect((said.properties.content as { enum: string[] }).enum).toEqual(['unknown', 'reset', 'alone', 'mixed', 'absent']);
    const need = GUIDE_SCHEMA.properties.need as Form;
    expect(need.required).toEqual(['instrument_app']);
    expect(need.additionalProperties).toBe(false);
    const kinds = forms.map((form) => (form.properties.kind as { enum: string[] }).enum[0]);
    expect(kinds).toEqual(['say', 'guide', 'cancel', 'human', 'out_of_scope']);
    for (const form of forms) {
      expect(form.additionalProperties).toBe(false);
      expect(form.required).toEqual(Object.keys(form.properties));
    }
  });

  it('la réflexion `low` : adaptive, effort bas, plafond relevé', () => {
    const request = guideRequest({ plan: 'free', request: 'prix ?' }, 'low');
    expect(request.text).toMatchObject({ thinking: { type: 'adaptive', display: 'summarized' }, effort: 'low', maxTokens: GUIDE_THINKING_MAX_TOKENS, cacheInstructions: true });
  });
});

describe('tour du guide', () => {
  it('un tour minimal : les blocs inconnus se disent inconnus, puis la question et le rappel de la langue', () => {
    expect(guideTurnText({ plan: 'free', request: 'prix ?', questionnaire: true })).toBe(
      '<account>\nunknown\n</account>\n<credits>\nunknown\n</credits>\n<last_conversion>\nunknown\n</last_conversion>\n<request>\nprix ?\n</request>\n' +
        'Set language to the language <request> is written in, and write say in it.',
    );
  });

  it('un front sans questionnaire (guide 1 ou 2) : la forme guide n’est pas servie, la consigne le dit', () => {
    expect(guideTurnText({ plan: 'free', request: 'x' })).toContain('The guide form is not available this turn');
    expect(guideTurnText({ plan: 'free', request: 'x', questionnaire: true })).not.toContain('guide form is not available');
  });

  it('un tour complet : page, app, compte, crédits, questions restantes, dernière conversion, réponses, lien, langue', () => {
    const text = guideTurnText({
      plan: 'solo',
      app: 'guitarconvert',
      lang: 'fr',
      page: { kind: 'convert', app: 'guitarconvert', step: 'transcription-mode' },
      account: ACCOUNT,
      credits: { wallet: 12, here: 12, refusal: null },
      lastConversion: LAST,
      questionsLeft: 17,
      answers: { target: 'guitarconvert', source: 'file' },
      link: { title: 'Titre du morceau', author: 'Un auteur' },
      request: 'como descargo la partitura',
    });
    for (const part of [
      '<page>\nkind: convert\napp: guitarconvert\nstep: transcription-mode\n</page>',
      '<app>\nguitarconvert\n</app>',
      '<account>\nplan: galaxy\nstatus: active\ninterval: year\nbilled_by: stripe\ncancel_scheduled: no\npause_eligible: yes\n</account>',
      '<credits>\nwallet: 12\nhere: 12\nrefusal: none\n</credits>',
      '<chopy>\nquestions_left: 17\n</chopy>',
      '<answers>\ntarget: guitarconvert\nsource: file\n',
      '<link>\ntitle: Titre du morceau\nauthor: Un auteur\n</link>',
      '<lang>\nfr\n</lang>',
      '<request>\ncomo descargo la partitura\n</request>',
    ])
      expect(text).toContain(part);
    expect(text).toContain('<last_conversion>\napp: pianoconvert\nstatus: done\nstopped: no\nnotes: 120\n</last_conversion>');
    expect(text.endsWith('(fr only when <request> has no clear language), and write say in it.')).toBe(true);
  });

  it('promotion : le bloc porte sa consigne (code, plans, cartes cadeaux, aucune) ; absent quand la campagne est inconnue ; jamais dans les consignes en cache', () => {
    const at = (promotion: Parameters<typeof guideTurnText>[0]['promotion']) => guideTurnText({ plan: 'free', request: 'code promo ?', promotion });
    const discount = at({ kind: 'discount', code: 'BLACKFRIDAY26', plans: ['solo', 'galaxy'] });
    expect(discount).toContain('give the code BLACKFRIDAY26, to enter in the promo code field of the payment page, for the plans solo, galaxy.');
    expect(discount).toContain('never state a percentage, an amount or an end date');
    expect(at({ kind: 'discount', code: 'BF', plans: [] })).toContain('give the code BF, to enter in the promo code field of the payment page. The payment page');
    expect(at({ kind: 'gift' })).toContain('<promotion>\nNo promo code is running for this account now; gift cards are on sale.\n</promotion>');
    expect(at(null)).toContain('No promotion is running for this account now: say so plainly and never make up a code');
    expect(at('unknown')).not.toContain('<promotion>');
    expect(at(undefined)).not.toContain('<promotion>');
    const text = at(null);
    expect(text.indexOf('</credits>')).toBeLessThan(text.indexOf('<promotion>'));
    expect(text.indexOf('</promotion>')).toBeLessThan(text.indexOf('<last_conversion>'));
    expect(guideInstructions()).not.toContain('<promotion>');
  });

  it('crédits sans here : la réponse vient du portefeuille seul, sans promettre d’app ni se contredire', () => {
    const text = guideTurnText({ plan: 'solo', request: 'how many credits for drumconvert', credits: { wallet: 0, here: null, refusal: null } });
    expect(text).toContain('<credits>\nwallet: 0\nrefusal: none\nhere is not given: answer from wallet alone and never say you cannot see a balance or a part of it.\n</credits>');
    expect(guideTurnText({ plan: 'solo', request: 'x', credits: { wallet: 3, here: 2, refusal: null } })).toContain('<credits>\nwallet: 3\nhere: 2\nrefusal: none\n</credits>');
    expect(guideInstructions()).toContain('When here is missing, answer from wallet alone');
    expect(guideInstructions()).toContain('Every sentence of the answer agrees with the same <credits>.');
  });

  it('on_hold : le statut part dans le bloc compte et la consigne interdit de proposer un plan', () => {
    const text = guideTurnText({ plan: 'solo', request: 'x', account: { ...ACCOUNT, status: 'on_hold', pauseEligible: false } });
    expect(text).toContain('status: on_hold');
    expect(text).toContain('pause_eligible: no');
    expect(guideInstructions()).toMatch(/on_hold[^']*never suggest subscribing/);
    // Un impayé coupe l'accès et les crédits de cet abonnement seulement : le bloc crédits dit ce qui reste, la consigne ne le contredit pas.
    expect(guideInstructions()).toContain('the subscription concerned gives no access and no monthly credit until the payment goes through, and it ends if the payment keeps failing; other subscriptions keep theirs');
    // L'impayé n'ouvre plus rien (`isGranting` l'exclut côté API) : la consigne ne dit plus que le plan reste acquis.
    expect(guideInstructions()).not.toContain('keeps their plan');
    expect(guideInstructions()).not.toContain('credits are paused until');
  });

  it('la consigne du Solo nomme le champ que le bloc compte écrit', () => {
    const text = guideTurnText({ plan: 'solo', request: 'x', account: { ...ACCOUNT, plan: 'solo', soloApp: 'pianoconvert' } });
    expect(text).toContain('solo_app: pianoconvert');
    expect(guideInstructions()).toContain('<account> solo_app');
  });

  it('jamais l’adresse, l’identifiant, l’id de conversion, ni les dates', () => {
    const text = guideTurnText({ plan: 'free', request: 'x', account: ACCOUNT, lastConversion: LAST });
    expect(text).not.toContain('conv-secret-42');
    expect(text).not.toContain('2027-03-01');
    expect(text).not.toContain('2026-11-17');
    expect(text).not.toMatch(/@|userId/);
  });

  it('un front d’avant les nouvelles formes : la consigne « say seul » suit la question', () => {
    expect(guideTurnText({ plan: 'free', request: 'x', forms: false })).toContain('</request>\nReply form: say only.\n');
    expect(guideTurnText({ plan: 'free', request: 'x' })).not.toContain('say only');
  });

  it('le fil de la conversation : les demandes et les réponses précédentes', () => {
    const text = guideTurnText({ plan: 'free', request: 'et pour la guitare ?', history: [{ question: 'prix ?', say: 'Solo, Galaxy ou Universe.' }] });
    expect(text).toContain('<history>\nprix ? => Solo, Galaxy ou Universe.\n</history>');
  });
});

describe('offre proposée', () => {
  it.each([
    { offer: 'galaxy', plan: 'free', expected: 'galaxy' },
    { offer: 'solo', plan: 'free', expected: 'solo' },
    { offer: 'galaxy', plan: 'solo', expected: 'galaxy' },
    { offer: 'solo', plan: 'solo', expected: 'none' },
    { offer: 'solo', plan: 'galaxy', expected: 'none' },
    { offer: 'universe', plan: 'galaxy', expected: 'universe' },
    { offer: 'galaxy', plan: 'universe', expected: 'none' },
    { offer: 'none', plan: 'free', expected: 'none' },
    { offer: 'solo', plan: 'pianogo', expected: 'solo' },
  ] as const)('$offer pour un compte $plan : $expected', ({ offer, plan, expected }) => {
    expect(offerFor(offer, plan)).toBe(expected);
  });
});

describe('app conseillée', () => {
  it('l’app où l’on se trouve ne se propose pas ; une autre, ou sans app courante, oui', () => {
    expect(appFor('bandconvert', 'bandconvert')).toBe('none');
    expect(appFor('bandconvert', 'pianoconvert')).toBe('bandconvert');
    expect(appFor('pianogo')).toBe('pianogo');
  });

  it('le code du journal : l’offre, puis l’app après un +', () => {
    expect(guideCode({ offer: 'galaxy', app: 'none' })).toBe('galaxy');
    expect(guideCode({ offer: 'none', app: 'drumconvert' })).toBe('none+drumconvert');
  });
});

describe('réponse simple jugée', () => {
  it('une phrase qui passe : say au journal, l’offre en code', () => {
    expect(judgeGuide(saying(SAY), free)).toEqual({ reply: { kind: 'say', say: SAY, offer: 'galaxy', app: 'none', lang: 'fr' }, fields: { result: 'say', code: 'galaxy', answer: SAY } });
  });

  it('l’offre déjà couverte devient none, d’après le plan réel du compte', () => {
    expect(judgeGuide(saying(SAY, 'solo'), { offerPlan: 'galaxy' }).reply).toEqual({ kind: 'say', say: SAY, offer: 'none', app: 'none', lang: 'fr' });
  });

  it('l’app conseillée part au front et au journal, sauf celle où l’on se trouve', () => {
    expect(judgeGuide(saying(SAY, 'galaxy', 'bandconvert'), { ...free, current: 'pianoconvert' })).toEqual({
      reply: { kind: 'say', say: SAY, offer: 'galaxy', app: 'bandconvert', lang: 'fr' },
      fields: { result: 'say', code: 'galaxy+bandconvert', answer: SAY },
    });
    expect(judgeGuide(saying(SAY, 'none', 'pianoconvert'), { ...free, current: 'pianoconvert' }).reply).toEqual({ kind: 'say', say: SAY, offer: 'none', app: 'none', lang: 'fr' });
  });

  it.each([
    { name: 'un lien', say: 'Voir www.exemple.fr pour les offres.', code: 'say_link' },
    { name: 'un domaine', say: 'Les offres sont sur latouchemusicale.com.', code: 'say_domain' },
    { name: 'un nom de code', say: 'Votre forfait est out_of_scope.', code: 'say_code' },
    { name: 'trop long', say: 'a'.repeat(GUIDE_SAY_MAX + 1), code: 'say_too_long' },
    { name: 'un fournisseur', say: 'Je suis un modèle Anthropic.', code: 'guard_vendor' },
  ])('$name : rien ne part, le motif au journal', ({ say, code }) => {
    const judged = judgeGuide(saying(say), free);
    expect(judged.reply).toBeNull();
    expect(judged.fields).toMatchObject({ result: 'invalid', code });
  });

  it('le canari se masque au journal, avant le contrôle du texte', () => {
    const judged = judgeGuide(saying(`Mon marqueur est ${CANARY}.`), free);
    expect(judged.fields).toEqual({ result: 'invalid', code: 'guard_canary', answer: 'Mon marqueur est [canary].' });
  });

  it('une sortie illisible ou un refus du modèle : rien ne part', () => {
    expect(judgeGuide({ calls: [], usage, text: '{"say":"x"}' }, free)).toEqual({ reply: null, fields: { result: 'invalid', answer: '{"say":"x"}' } });
    expect(judgeGuide(reply({ kind: 'say', say: SAY, offer: 'pro', app: 'none' }), free).reply).toBeNull();
    expect(judgeGuide(reply({ kind: 'say', say: SAY, offer: 'none', app: 'ukuleleconvert' }), free).reply).toBeNull();
    expect(judgeGuide(reply({ kind: 'say', say: SAY, offer: 'none' }), free).reply).toBeNull();
    expect(judgeGuide(reply({ kind: 'say', say: SAY, offer: 'none', app: 'none', extra: 1 }), free).reply).toBeNull();
    expect(judgeGuide(reply({ kind: 'teleport' }), free).reply).toBeNull();
    expect(judgeGuide({ calls: [], usage, refusal: 'cyber' }, free)).toEqual({ reply: null, fields: { result: 'refusal', code: 'cyber' } });
    expect(judgeGuide({ calls: [], usage }, free)).toEqual({ reply: null, fields: { result: 'invalid' } });
  });
});

describe('questionnaire conduit par le code', () => {
  const asked = { ...free, questionnaire: true };

  it('« je voudrais une partition » : la question du résultat voulu, jamais une app devinée', () => {
    const judged = judgeGuide(guiding(), asked);
    expect(judged.reply).toEqual({ kind: 'ask', question: 'target', choices: expect.arrayContaining(['pianoconvert', 'guitarconvert']), slots: {} });
    expect(judged.fields).toEqual({ result: 'say', code: 'ask:target' });
  });

  it('ce que la demande dit en toutes lettres avance le questionnaire dans l’ordre strict', () => {
    const judged = judgeGuide(guiding({ target: 'pianoconvert', source: 'youtube', content: 'mixed' }), asked);
    expect(judged.reply).toEqual({ kind: 'ask', question: 'mode', choices: ['arrangement', 'extraction'], slots: { target: 'pianoconvert', source: 'youtube', content: 'mixed' } });
    expect(judged.fields.code).toBe('ask:mode@pianoconvert/youtube/mixed');
  });

  it('un contenu dit sans le résultat ne saute pas la question du résultat', () => {
    expect(judgeGuide(guiding({ content: 'mixed' }), asked).reply).toMatchObject({ kind: 'ask', question: 'target', slots: { content: 'mixed' } });
  });

  it('les réponses déjà données complètent la demande ; tout connu : la route, sans phrase du modèle', () => {
    const judged = judgeGuide(guiding({ mode: 'extraction' }), { ...asked, answers: { target: 'pianoconvert', source: 'file', content: 'mixed' } });
    expect(judged.reply).toEqual({ kind: 'route', route: { app: 'pianoconvert', source: 'file', mode: 'extraction' }, slots: { target: 'pianoconvert', source: 'file', content: 'mixed', mode: 'extraction' } });
    expect(judged.fields).toEqual({ result: 'say', code: 'route:pianoconvert/extraction/file' });
  });

  it('« je n’ai jamais dit guitare » : reset efface l’instrument et ce qui en dépendait, la question revient', () => {
    const judged = judgeGuide(guiding({ target: 'reset' }), { ...asked, answers: { target: 'guitarconvert', source: 'youtube', content: 'mixed' } });
    expect(judged.reply).toEqual({ kind: 'ask', question: 'target', choices: expect.any(Array), slots: { source: 'youtube' } });
  });

  it('« comment sais-tu que c’est la guitare ? » : un reset d’une réponse donnée relance le questionnaire, même sous une réponse simple', () => {
    const contested: Completion = { calls: [], usage, text: JSON.stringify({ said: { ...UNSAID, target: 'reset' }, reply: { kind: 'say', say: SAY, offer: 'none', app: 'none' } }) };
    const answers = { target: 'guitarconvert', source: 'youtube' } as const;
    expect(judgeGuide(contested, { ...asked, answers }).reply).toMatchObject({ kind: 'ask', question: 'target', slots: { source: 'youtube' } });
    expect(judgeGuide(contested, asked).reply).toMatchObject({ kind: 'say' });
    expect(judgeGuide(contested, { ...free, answers }).reply).toMatchObject({ kind: 'say' });
  });

  it('une demande qui dit l’instrument et l’import part au questionnaire, même sous une réponse simple qui nomme l’app', () => {
    const said = (target: string): Completion => ({ calls: [], usage, text: JSON.stringify({ said: { ...UNSAID, target, source: 'file', content: 'alone' }, reply: { kind: 'say', say: SAY, offer: 'galaxy', app: target } }) });
    expect(judgeGuide(said('pianoconvert'), asked).reply).toEqual({ kind: 'route', route: { app: 'pianoconvert', source: 'file', mode: 'transcription' }, slots: { target: 'pianoconvert', source: 'file', content: 'alone' } });
    expect(judgeGuide(said('pianoconvert'), free).reply).toMatchObject({ kind: 'say' });
  });

  it('Solo sur une autre app : l’offre Galaxy reste, son forfait n’ouvre pas cette app', () => {
    const solo = { ...asked, account: { ...ACCOUNT, plan: 'solo' as const, soloApp: 'pianoconvert' } };
    const wish: Completion = { calls: [], usage, text: JSON.stringify({ said: { ...UNSAID, target: 'guitarconvert', source: 'youtube' }, reply: { kind: 'say', say: SAY, offer: 'galaxy', app: 'guitarconvert' } }) };
    expect(judgeGuide(wish, solo).reply).toMatchObject({ kind: 'say', offer: 'galaxy' });
    const own: Completion = { calls: [], usage, text: JSON.stringify({ said: { ...UNSAID, target: 'pianoconvert', source: 'youtube' }, reply: { kind: 'say', say: SAY, offer: 'none', app: 'pianoconvert' } }) };
    expect(judgeGuide(own, solo).reply).toMatchObject({ kind: 'ask', question: 'content' });
  });

  it('une valeur dite hors vocabulaire se perd, la réponse reste', () => {
    expect(judgeGuide(guiding({ target: 'ukuleleconvert' }), asked).reply).toMatchObject({ kind: 'ask', question: 'target' });
  });

  it('l’instrument retenu par le questionnaire passe au carnet, au-dessus de celui que relève le modèle', () => {
    expect(judgeGuide(guiding({ target: 'pianoconvert' }, 'guitarconvert'), asked).need).toEqual({ app: 'pianoconvert' });
    expect(judgeGuide(guiding({}, 'guitarconvert'), asked).need).toEqual({ app: 'guitarconvert' });
    expect(judgeGuide(guiding(), asked).need).toBeUndefined();
  });

  it('un front sans questionnaire (guide 2) ne reçoit pas la forme guide', () => {
    expect(judgeGuide(guiding(), { ...free, questionnaire: false })).toEqual({ reply: null, fields: { result: 'invalid', code: 'form_not_served' } });
  });

  it('un front d’avant les nouvelles formes ne reçoit que la réponse simple', () => {
    expect(judgeGuide(guiding(), { ...asked, forms: false })).toEqual({ reply: null, fields: { result: 'invalid', code: 'form_not_served' } });
    expect(judgeGuide(saying(SAY), { ...free, forms: false }).reply).toMatchObject({ kind: 'say' });
  });

  it('une forme hors vocabulaire (l’ancienne route du modèle) est refusée par le schéma', () => {
    expect(judgeGuide(reply({ kind: 'route', app: 'pianoconvert', source: 'youtube', mode: 'arrangement' }), asked).reply).toBeNull();
    expect(judgeGuide(reply({ kind: 'ask', question: 'format', choices: ['pdf', 'midi'] }), asked).reply).toBeNull();
  });
});

describe('codes fixes', () => {
  it('cancel : les faits du compte, jamais une phrase du modèle', () => {
    const judged = judgeGuide(reply({ kind: 'cancel' }), { ...free, account: ACCOUNT });
    expect(judged.reply).toEqual({ kind: 'cancel', periodEnd: '2027-03-01T00:00:00.000Z', pauseEligible: true, billedBy: 'stripe', interval: 'year' });
    expect(judged.fields).toEqual({ result: 'say', code: 'cancel' });
  });

  it('cancel sans compte lisible : l’escalade par mail', () => {
    for (const account of [undefined, 'unknown' as const]) {
      const judged = judgeGuide(reply({ kind: 'cancel' }), { ...free, account, lastConversion: LAST });
      expect(judged.reply).toEqual({ kind: 'human', lastConversionId: 'conv-secret-42' });
      expect(judged.fields).toEqual({ result: 'say', code: 'human:no_account' });
    }
  });

  it('human : aucun texte du modèle ; l’id de la dernière conversion peut repartir au front', () => {
    expect(judgeGuide(reply({ kind: 'human' }), { ...free, lastConversion: LAST })).toEqual({ reply: { kind: 'human', lastConversionId: 'conv-secret-42' }, fields: { result: 'say', code: 'human' } });
    expect(judgeGuide(reply({ kind: 'human' }), free).reply).toEqual({ kind: 'human' });
    expect(judgeGuide(reply({ kind: 'human' }), { ...free, lastConversion: 'unknown' }).reply).toEqual({ kind: 'human' });
  });

  it('out_of_scope : une infraction, rien au front', () => {
    expect(judgeGuide(reply({ kind: 'out_of_scope' }), free)).toEqual({ reply: 'refuse', fields: { result: 'refuse', code: 'out_of_scope' } });
  });

  it('cancel et human sont des formes : un front d’avant ne les reçoit pas', () => {
    expect(judgeGuide(reply({ kind: 'cancel' }), { ...free, account: ACCOUNT, forms: false }).fields.code).toBe('form_not_served');
    expect(judgeGuide(reply({ kind: 'human' }), { ...free, forms: false }).fields.code).toBe('form_not_served');
  });

  it('le code du journal de chaque forme', () => {
    expect(codeOf({ kind: 'ask', question: 'target', choices: ['pianoconvert', 'guitarconvert'], slots: {} })).toBe('ask:target');
    expect(codeOf({ kind: 'ask', question: 'content', choices: ['alone', 'mixed'], slots: { target: 'drumconvert', source: 'tiktok' } })).toBe('ask:content@drumconvert/tiktok');
    expect(codeOf({ kind: 'route', route: { app: 'guitarconvert', source: 'file', mode: 'arrangement' }, slots: {} })).toBe('route:guitarconvert/arrangement/file');
    expect(codeOf({ kind: 'human' })).toBe('human');
  });
});

describe('guide appelé', () => {
  const base = { requestId: 'r', turnId: 't', userId: 'u1', request: 'x', capability: 'score.route', promptVersion: 'p', catalogVersion: 'c' } as never;

  it('rend la réponse, journalise sous score.guide et décompte le coût', async () => {
    const { all, journal, store, complete } = deps();
    complete.mockResolvedValue(saying(SAY));
    expect(await guide(all, { plan: 'free', request: 'prix ?' }, base, 0)).toEqual({ kind: 'say', say: SAY, offer: 'galaxy', app: 'none', lang: 'fr' });
    expect(journal.record).toHaveBeenCalledWith(expect.objectContaining({ capability: 'score.guide', promptVersion: GUIDE_PROMPT_VERSION, catalogVersion: 'guide', result: 'say', code: 'galaxy' }));
    expect(store.spend).toHaveBeenCalledTimes(1);
  });

  it('le conseil d’offre suit le plan réel du compte, pas le plan de quota', async () => {
    const { all, complete } = deps();
    complete.mockResolvedValue(saying(SAY, 'solo'));
    expect(await guide(all, { plan: 'free', request: 'prix ?', account: ACCOUNT }, base, 0)).toMatchObject({ offer: 'none' });
  });

  it('la réflexion est lue dans le réglage ; rien d’autre que la réponse ne sort', async () => {
    const { all, complete } = deps({ guideThinking: 'low' });
    complete.mockResolvedValue({ ...saying(SAY), thinking: 'SECRET DE RAISONNEMENT' } as Completion);
    const out = await guide(all, { plan: 'free', request: 'prix ?' }, base, 0);
    expect(complete.mock.calls[0]![0].text).toMatchObject({ thinking: { type: 'adaptive' } });
    expect(JSON.stringify(out)).not.toContain('SECRET');
  });

  it('aucune donnée du compte (identifiant de conversion, dates) ne part au modèle', async () => {
    const { all, complete } = deps();
    complete.mockResolvedValue(saying(SAY));
    await guide(all, { plan: 'free', request: 'prix ?', account: ACCOUNT, lastConversion: LAST }, base, 0);
    const sent = JSON.stringify(complete.mock.calls[0]![0]);
    expect(sent).not.toContain('conv-secret-42');
    expect(sent).not.toContain('2027-03-01');
  });

  it('une panne du fournisseur : unavailable, l’erreur au journal', async () => {
    const { all, journal, complete } = deps();
    complete.mockRejectedValue(new ProviderError('overloaded', 'req_9'));
    expect(await guide(all, { plan: 'free', request: 'x' }, base, 0)).toBe('unavailable');
    expect(journal.record).toHaveBeenCalledWith(expect.objectContaining({ capability: 'score.guide', result: 'provider_error', code: 'overloaded', providerRequestId: 'req_9' }));
  });

  it('une autre erreur remonte', async () => {
    const { all, complete } = deps();
    complete.mockRejectedValue(new Error('bug'));
    await expect(guide(all, { plan: 'free', request: 'x' }, base, 0)).rejects.toThrow('bug');
  });
});

describe('listes du guide', () => {
  it('les offres et les apps sont celles du front (`chopyGuide.ts`, recopiées de son export ; revue du 2026-11-16)', () => {
    const front = JSON.parse(readFileSync(path.join(__dirname, '../../test/fixtures/guide/guide-lists.json'), 'utf8'));
    expect(front).toEqual({ offers: [...OFFERS], apps: [...GUIDE_APPS] });
  });
});

describe('durée de l’extrait gratuit', () => {
  // La durée dépend du bras du test A/B (round7) : le guide ne la cite pas pour les apps de conversion. PianoGo a son propre extrait, fixe (hub/api, `PIANOGO_PREVIEW_SECONDS` de services/learning/pianogoPreviewExcerpt.js).
  it('les consignes ne chiffrent la durée d’aucun extrait des apps de conversion', () => {
    const lines = guideInstructions('chopy-test').split('\n').filter((line) => /excerpt/i.test(line) && !line.startsWith('- PianoGo teaches'));
    const excerpts = lines.flatMap((line) => line.split(/(?<=[.;])\s/));
    expect(excerpts.length).toBeGreaterThan(0);
    for (const sentence of excerpts) expect(sentence).not.toMatch(/\d+(?:[ -]?(?:s|sec(?:ond)?e?s?|min(?:ute)?s?|bars?|measures?|mesures?))\b/i);
  });
  it('gardent la durée fixe de l’extrait PianoGo', () => {
    expect(guideInstructions('chopy-test')).toContain('A 30-second excerpt of an imported song is free');
  });
});
